package com.kingzcheung.xime.speech

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * 本地模型导入的纯逻辑：文件角色识别（int8 优先 / 繁体词表优先）与模型 id 清洗。
 */
class AsrModelImporterTest {

    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun `识别模型文件并优先 int8 与繁体词表`() {
        val root = tmp.newFolder("extracted")
        val sub = File(root, "onnx-int8-480ms").apply { mkdirs() }
        File(sub, "encoder.onnx").writeText("x")
        File(sub, "encoder.int8.onnx").writeText("x")
        File(sub, "decoder.onnx").writeText("x")
        File(sub, "joiner.int8.onnx").writeText("x")
        File(sub, "tokens.txt").writeText("a 0\nb 1\n")
        File(sub, "tokens_traditional.txt").writeText("a 0\nb 1\n")

        val detected = AsrModelImporter.detectModelFiles(root)!!
        assertEquals("encoder.int8.onnx", detected.encoderFile.name)
        assertEquals("decoder.onnx", detected.decoderFile.name)
        assertEquals("joiner.int8.onnx", detected.joinerFile.name)
        assertEquals("tokens_traditional.txt", detected.tokensFile.name)
        assertEquals("onnx-int8-480ms", detected.baseName)
    }

    @Test
    fun `只有 tokens_txt 时也能识别`() {
        val root = tmp.newFolder("plain")
        File(root, "encoder.int8.onnx").writeText("x")
        File(root, "decoder.onnx").writeText("x")
        File(root, "joiner.int8.onnx").writeText("x")
        File(root, "tokens.txt").writeText("a 0\n")

        val detected = AsrModelImporter.detectModelFiles(root)!!
        assertEquals("tokens.txt", detected.tokensFile.name)
    }

    @Test
    fun `缺少词表时返回 null`() {
        val root = tmp.newFolder("missing")
        File(root, "encoder.int8.onnx").writeText("x")
        File(root, "decoder.onnx").writeText("x")
        File(root, "joiner.int8.onnx").writeText("x")
        assertNull(AsrModelImporter.detectModelFiles(root))
    }

    @Test
    fun `模型 id 去扩展名并只保留 ASCII`() {
        assertEquals(
            "x-asr-zh-tw-native-itn",
            AsrModelImporter.sanitizeModelId("X-ASR-zh-TW-native-ITN.tar.bz2"),
        )
        assertEquals(
            "encoder-int8",
            AsrModelImporter.sanitizeModelId("encoder.int8.zip"),
        )
        // 纯中文名会退化成 imported，避免中文目录名与偏好键
        assertEquals("imported", AsrModelImporter.sanitizeModelId("繁體模型"))
    }
}
