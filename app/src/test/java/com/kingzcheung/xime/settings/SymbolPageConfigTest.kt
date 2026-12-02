package com.kingzcheung.xime.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `keyboard.symbol_page`（内建符号页可选配置）解析：
 * 缺省值必须等于上游原始行为，个性化差异只在 custom 层覆盖。
 */
class SymbolPageConfigTest {

    @Test
    fun `未配置时全部走上游默认`() {
        val cfg = KeysConfigHelper.mergeSymbolPageConfigs(
            KeysConfigHelper.parseSymbolPageConfigYamlText(null),
            KeysConfigHelper.parseSymbolPageConfigYamlText(null),
        )
        assertEquals(0, cfg.columns) // 0 = 上游自适应列数
        assertTrue(cfg.topBack)
        assertTrue(cfg.bottomDelete)
        assertTrue(cfg.side.isEmpty())
        assertFalse(cfg.oneShot)
    }

    @Test
    fun `custom 逐字段覆盖内置`() {
        val builtIn = """
            keyboard:
              symbol_page:
                columns: 8
                bottom_delete: false
        """.trimIndent()
        val custom = """
            keyboard:
              symbol_page:
                columns: 4
                side: [back, delete, panel_lock]
                one_shot: true
        """.trimIndent()
        val cfg = KeysConfigHelper.mergeSymbolPageConfigs(
            KeysConfigHelper.parseSymbolPageConfigYamlText(custom),
            KeysConfigHelper.parseSymbolPageConfigYamlText(builtIn),
        )
        assertEquals(4, cfg.columns)
        // custom 未写 top_back → 上游默认 true
        assertTrue(cfg.topBack)
        // custom 未写 bottom_delete → 采用内置层 false
        assertFalse(cfg.bottomDelete)
        assertEquals(
            listOf(listOf("back"), listOf("delete"), listOf("panel_lock")),
            cfg.side,
        )
        assertTrue(cfg.oneShot)
    }

    @Test
    fun `columns 为 0 表示自适应且超范围被钳制`() {
        val zero = KeysConfigHelper.mergeSymbolPageConfigs(
            KeysConfigHelper.parseSymbolPageConfigYamlText("keyboard:\n  symbol_page:\n    columns: 0\n"),
            null,
        )
        assertEquals(0, zero.columns)
        val big = KeysConfigHelper.mergeSymbolPageConfigs(
            KeysConfigHelper.parseSymbolPageConfigYamlText("keyboard:\n  symbol_page:\n    columns: 99\n"),
            null,
        )
        assertEquals(20, big.columns)
    }

    @Test
    fun `面板只有 right 时不是 columns 形态`() {
        val custom = """
            keyboard:
              common_symbols:
                type: full
                layout:
                  rows:
                    - ["，", "。"]
                  right: [back, delete, panel_lock]
        """.trimIndent()
        val layout = KeysConfigHelper.parsePanelLayoutYamlText(custom, "common_symbols")!!
        assertFalse("right 只在 rows 模式加右列，不应变成 columns 形态", layout.columns)
        assertEquals(
            listOf(listOf("back"), listOf("delete"), listOf("panel_lock")),
            layout.right,
        )
    }

    @Test
    fun `分类顺序从 categories 列表读取`() {
        val custom = """
            keyboard:
              symbol_page:
                categories: [punctuationSymbols, あ, katakanaSymbols]
        """.trimIndent()
        val cfg = KeysConfigHelper.mergeSymbolPageConfigs(
            KeysConfigHelper.parseSymbolPageConfigYamlText(custom),
            null,
        )
        assertEquals(listOf("punctuationSymbols", "あ", "katakanaSymbols"), cfg.categories)
        // 未配置时为内置顺序
        val none = KeysConfigHelper.mergeSymbolPageConfigs(null, null)
        assertTrue(none.categories.isEmpty())
    }
}
