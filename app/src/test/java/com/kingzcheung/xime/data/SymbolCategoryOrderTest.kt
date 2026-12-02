package com.kingzcheung.xime.data

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * 符号页分类顺序：`keyboard.symbol_page.categories` 只调顺序，
 * 漏写的、写错的分类都不能让分类丢失（否则用户配错一行就找不到那页）。
 */
class SymbolCategoryOrderTest {

    private val builtIn = listOf(
        SymbolCategory(name = "中", id = "punctuationSymbols", symbols = listOf("。")),
        SymbolCategory(name = "英", id = "englishSymbols", symbols = listOf(".")),
        SymbolCategory(name = "数", id = "mathematicalSymbols", symbols = listOf("+")),
    )

    @Test
    fun `未配置时保持内置顺序`() {
        assertEquals(builtIn, orderSymbolCategories(builtIn, emptyList()))
    }

    @Test
    fun `按 id 重排，未列出的按内置顺序追加`() {
        val ordered = orderSymbolCategories(builtIn, listOf("mathematicalSymbols", "punctuationSymbols"))
        assertEquals(
            listOf("mathematicalSymbols", "punctuationSymbols", "englishSymbols"),
            ordered.map { it.id },
        )
    }

    @Test
    fun `显示名也能作为键`() {
        val ordered = orderSymbolCategories(builtIn, listOf("数", "英"))
        assertEquals(listOf("mathematicalSymbols", "englishSymbols", "punctuationSymbols"), ordered.map { it.id })
    }

    @Test
    fun `写错的键被忽略且不丢分类`() {
        val ordered = orderSymbolCategories(builtIn, listOf("nope", "englishSymbols"))
        assertEquals(listOf("englishSymbols", "punctuationSymbols", "mathematicalSymbols"), ordered.map { it.id })
    }

    @Test
    fun `重复键只出现一次`() {
        val ordered = orderSymbolCategories(builtIn, listOf("englishSymbols", "englishSymbols"))
        assertEquals(3, ordered.size)
        assertEquals("englishSymbols", ordered.first().id)
    }
}
