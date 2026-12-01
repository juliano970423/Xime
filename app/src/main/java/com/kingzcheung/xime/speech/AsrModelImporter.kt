package com.kingzcheung.xime.speech

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.kingzcheung.xime.model.ModelStorage
import com.kingzcheung.xime.util.FileLogger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.zip.ZipInputStream

/**
 * 本地 ASR 模型导入。
 *
 * 支持 `.zip` / `.tar.bz2`（与模型市场下载包同格式），包内需含
 * `encoder*.onnx` / `decoder*.onnx` / `joiner*.onnx` 与 `tokens*.txt`
 * （有 `tokens_traditional.txt` 时优先用它，模型直出繁体）。
 *
 * 导入后落到 `filesDir/models/<id>/` 并写 `profile.json` 记录文件角色，
 * 与索引下载的模型共用同一套目录约定；`AsrModelManager` 会扫描本地 profile
 * 把它们列进模型清单（含 `:asr` 进程，不依赖远程索引）。
 */
object AsrModelImporter {

    private const val TAG = "AsrModelImporter"

    /** 本地导入模型的描述文件（与索引模型区分，同时提供文件角色映射）。 */
    const val PROFILE_FILE = "profile.json"

    @Serializable
    data class LocalProfile(
        val name: String = "",
        val encoderFile: String = "",
        val decoderFile: String = "",
        val joinerFile: String = "",
        val tokensFile: String = "tokens.txt",
        val importedAt: Long = 0L,
    )

    sealed interface Result {
        data class Success(val id: String, val name: String, val tokensFile: String) : Result
        data class Failure(val message: String) : Result
    }

    /** 压缩包内识别出的模型文件。 */
    internal data class Detected(
        val encoderFile: File,
        val decoderFile: File,
        val joinerFile: File,
        val tokensFile: File,
        val baseName: String,
    )

    internal val json = Json { ignoreUnknownKeys = true; prettyPrint = true }

    /** 读取本地导入模型的描述；非本地导入或文件损坏时返回 null。 */
    fun readProfile(context: Context, modelId: String): LocalProfile? {
        val file = File(ModelStorage.getModelDir(context, modelId), PROFILE_FILE)
        if (!file.isFile) return null
        return runCatching { json.decodeFromString(LocalProfile.serializer(), file.readText()) }.getOrNull()
    }

    /** 列出所有本地导入模型（id 到 profile）。 */
    fun listLocalModels(context: Context): List<Pair<String, LocalProfile>> {
        val root = ModelStorage.getModelsRoot(context)
        return root.listFiles()
            ?.filter { it.isDirectory }
            ?.mapNotNull { dir -> readProfile(context, dir.name)?.let { dir.name to it } }
            ?: emptyList()
    }

    /** 从 SAF URI 导入模型。耗时含解压（几百 MB 模型可能数十秒），调用方应在 IO 线程。 */
    suspend fun import(context: Context, uri: Uri, displayName: String?): Result =
        withContext(Dispatchers.IO) {
            val tempRoot = File(context.cacheDir, "asr-import-${System.currentTimeMillis()}")
            try {
                if (!tempRoot.mkdirs()) return@withContext Result.Failure("无法创建临时目录")
                val archive = File(tempRoot, "archive")
                context.contentResolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(archive).use { output -> input.copyTo(output, 64 * 1024) }
                } ?: return@withContext Result.Failure("无法读取所选文件")
                if (archive.length() == 0L) return@withContext Result.Failure("所选文件为空")

                val extracted = File(tempRoot, "extracted").apply { mkdirs() }
                when {
                    isZip(archive) -> extractZip(archive, extracted)
                    isBzip2(archive) -> extractTarBz2(archive, extracted)
                    else -> return@withContext Result.Failure("不支持的格式（仅支持 .zip / .tar.bz2）")
                }

                val detected = detectModelFiles(extracted)
                    ?: return@withContext Result.Failure(
                        "压缩包里找不到 encoder/decoder/joiner 的 .onnx 或 tokens.txt"
                    )
                if (countLines(detected.tokensFile) < 100) {
                    return@withContext Result.Failure("词表文件内容异常（行数过少）")
                }

                val id = nextModelId(context, sanitizeModelId(displayName ?: detected.baseName))
                val dir = ModelStorage.getModelDir(context, id)
                if (!dir.mkdirs()) return@withContext Result.Failure("无法创建模型目录")
                try {
                    copyFile(detected.encoderFile, dir)
                    copyFile(detected.decoderFile, dir)
                    copyFile(detected.joinerFile, dir)
                    copyFile(detected.tokensFile, dir)

                    val profile = LocalProfile(
                        name = displayName?.substringBeforeLast('.')?.takeIf { it.isNotBlank() } ?: id,
                        encoderFile = detected.encoderFile.name,
                        decoderFile = detected.decoderFile.name,
                        joinerFile = detected.joinerFile.name,
                        tokensFile = detected.tokensFile.name,
                        importedAt = System.currentTimeMillis(),
                    )
                    File(dir, PROFILE_FILE).writeText(json.encodeToString(LocalProfile.serializer(), profile))
                    FileLogger.i(TAG, "Imported ASR model $id (tokens=${profile.tokensFile})")
                    Result.Success(id, profile.name, profile.tokensFile)
                } catch (e: Exception) {
                    dir.deleteRecursively()
                    throw e
                }
            } catch (e: Exception) {
                FileLogger.e(TAG, "import failed", e)
                Result.Failure(e.message ?: "导入失败")
            } finally {
                tempRoot.deleteRecursively()
            }
        }

    /** 删除本地导入模型（整个目录）。 */
    fun delete(context: Context, modelId: String): Boolean {
        val profile = readProfile(context, modelId) ?: return false
        FileLogger.i(TAG, "Delete local ASR model $modelId (${profile.name})")
        return ModelStorage.getModelDir(context, modelId).deleteRecursively()
    }

    /** SAF 文件名（无权限查询时回退到 URI 末段）。 */
    fun queryDisplayName(context: Context, uri: Uri): String? = try {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
    } catch (_: Exception) {
        null
    } ?: uri.lastPathSegment

    // ── 纯逻辑（可单测） ────────────────────────────────────────────────

    /**
     * 在解压目录里递归识别模型文件：角色前缀匹配，int8 优先；
     * 词表优先 `tokens_traditional.txt`（模型直出繁体），否则 `tokens.txt`。
     */
    internal fun detectModelFiles(root: File): Detected? {
        val files = root.walkTopDown().filter { it.isFile }.toList()
        fun pick(role: String): File? = files
            .filter { it.name.startsWith(role, ignoreCase = true) && it.name.endsWith(".onnx", true) }
            .sortedWith(compareByDescending<File> { it.name.contains("int8", true) }.thenBy { it.name.length })
            .firstOrNull()

        val encoder = pick("encoder") ?: return null
        val decoder = pick("decoder") ?: return null
        val joiner = pick("joiner") ?: return null
        val tokens = files.firstOrNull { it.name == "tokens_traditional.txt" }
            ?: files.firstOrNull { it.name == "tokens.txt" }
            ?: files.firstOrNull { it.name.startsWith("tokens", true) && it.name.endsWith(".txt", true) }
            ?: return null
        return Detected(encoder, decoder, joiner, tokens, encoder.parentFile?.name ?: root.name)
    }

    /** 文件名 → 合法模型 id（ASCII、小写、去压缩包扩展名；结果为空时用 imported）。 */
    internal fun sanitizeModelId(raw: String): String {
        var base = raw.trim().lowercase()
        for (suffix in listOf(".tar.bz2", ".tar.gz", ".zip", ".tar", ".bz2", ".gz")) {
            if (base.endsWith(suffix)) {
                base = base.removeSuffix(suffix)
                break
            }
        }
        val clean = base.map { ch ->
            if (ch in 'a'..'z' || ch in '0'..'9' || ch == '-' || ch == '_') ch else '-'
        }.joinToString("").trim('-', '_')
        return clean.take(48).ifBlank { "imported" }
    }

    // ── 内部实现 ────────────────────────────────────────────────────────

    private fun nextModelId(context: Context, base: String): String {
        val root = ModelStorage.getModelsRoot(context)
        if (!File(root, base).exists()) return base
        var index = 2
        while (File(root, "$base-$index").exists()) index++
        return "$base-$index"
    }

    private fun isZip(file: File): Boolean = file.inputStream().use { input ->
        val head = ByteArray(4)
        val n = input.read(head)
        n >= 4 && head[0] == 'P'.code.toByte() && head[1] == 'K'.code.toByte()
    }

    private fun isBzip2(file: File): Boolean = file.inputStream().use { input ->
        val head = ByteArray(3)
        val n = input.read(head)
        n >= 3 && head[0] == 'B'.code.toByte() && head[1] == 'Z'.code.toByte() && head[2] == 'h'.code.toByte()
    }

    private fun extractZip(archive: File, targetDir: File) {
        ZipInputStream(BufferedInputStream(FileInputStream(archive), 64 * 1024)).use { zin ->
            var entry = zin.nextEntry
            while (entry != null) {
                val name = entry.name.replace('\\', '/')
                val fileName = name.substringAfterLast('/')
                if (!entry.isDirectory && !name.startsWith("__MACOSX") && !fileName.startsWith(".")) {
                    val out = safeChild(targetDir, name)
                    out.parentFile?.mkdirs()
                    FileOutputStream(out).use { zin.copyTo(it, 64 * 1024) }
                }
                zin.closeEntry()
                entry = zin.nextEntry
            }
        }
    }

    private fun extractTarBz2(archive: File, targetDir: File) {
        FileInputStream(archive).use { fis ->
            BufferedInputStream(fis, 64 * 1024).use { bis ->
                BZip2CompressorInputStream(bis).use { bzIn ->
                    TarArchiveInputStream(bzIn).use { tarIn ->
                        var entry = tarIn.nextEntry
                        while (entry != null) {
                            val name = entry.name.replace('\\', '/')
                            val fileName = name.substringAfterLast('/')
                            if (entry.isFile && !fileName.startsWith(".")) {
                                val out = safeChild(targetDir, name)
                                out.parentFile?.mkdirs()
                                FileOutputStream(out).use { tarIn.copyTo(it, 64 * 1024) }
                            }
                            entry = tarIn.nextEntry
                        }
                    }
                }
            }
        }
    }

    /** 防目录穿越：解压目标必须落在 root 下。 */
    private fun safeChild(root: File, relative: String): File {
        val out = File(root, relative)
        val rootPath = root.canonicalPath + File.separator
        if (!out.canonicalPath.startsWith(rootPath)) {
            throw IOException("压缩包路径非法：$relative")
        }
        return out
    }

    private fun copyFile(source: File, targetDir: File) {
        val target = File(targetDir, source.name)
        source.inputStream().use { input ->
            FileOutputStream(target).use { output -> input.copyTo(output, 64 * 1024) }
        }
    }

    private fun countLines(file: File): Int = file.useLines { lines ->
        lines.take(100_000).count { it.isNotBlank() }
    }
}
