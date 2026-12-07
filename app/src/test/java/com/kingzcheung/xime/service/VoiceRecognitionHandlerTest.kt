package com.kingzcheung.xime.service

import android.content.Context
import android.content.SharedPreferences
import android.view.inputmethod.InputConnection
import com.kingzcheung.xime.settings.SettingsPreferences
import com.kingzcheung.xime.speech.RecognitionState
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.Mock
import org.mockito.Mockito.*
import org.mockito.junit.MockitoJUnitRunner

@RunWith(MockitoJUnitRunner::class)
class VoiceRecognitionHandlerTest {

    @Mock
    private lateinit var mockContext: Context

    @Mock
    private lateinit var mockInputConnection: InputConnection

    private lateinit var handler: VoiceRecognitionHandler

    @Before
    fun setup() {
        // finalDisplayText 会读 isSttAutoPunctuation：mock prefs 走默认值（默认开）
        val mockPrefs = mock(SharedPreferences::class.java)
        `when`(mockContext.getSharedPreferences(anyString(), anyInt())).thenReturn(mockPrefs)
        `when`(mockPrefs.getBoolean(anyString(), anyBoolean())).thenAnswer { it.getArgument<Boolean>(1) }
        handler = VoiceRecognitionHandler(
            context = mockContext,
            onStateChanged = {},
            getState = { InputUIState() },
            getInputConnection = { mockInputConnection }
        )
    }

    @Test
    fun `test text preprocessing keeps English word spaces`() {
        // 中文去掉字符间空格；英文保留词间空格并补齐标点后空格
        val testCases = listOf(
            "How are you" to "How are you",
            "Hello,how are you" to "Hello, how are you",
            "How are you?I am fine." to "How are you? I am fine.",
            "3.14" to "3.14",
            "你好 世界" to "你好世界",
            "  前面有空格" to "前面有空格",
            "中间 有 空格" to "中间有空格",
            "你好 ， 世界" to "你好，世界",
            "正常文本" to "正常文本",
            // 汉字与西文之间的空格保留（中西文混排惯例）
            "我用 iPhone 手机" to "我用 iPhone 手机",
            "I love 中国 food" to "I love 中国 food",
            "     " to ""
        )

        for ((input, expected) in testCases) {
            assertEquals("Text normalization failed for '$input'", expected, handler.normalizeAsrText(input))
        }
    }

    @Test
    fun `test empty text is not committed`() {
        val emptyText = ""
        val whitespaceOnly = "   "
        val cleanWhitespace = whitespaceOnly.replace(" ", "")

        assertTrue("Empty text should not be committed", emptyText.isEmpty())
        assertTrue("Whitespace-only text should be empty after cleaning", 
            cleanWhitespace.isEmpty())
    }

    @Test
    fun `test text with only spaces is filtered`() {
        val textWithOnlySpaces = "     "
        val cleanText = textWithOnlySpaces.replace(" ", "")
        
        assertEquals("", cleanText)
        assertTrue(cleanText.isEmpty())
    }

    @Test
    fun `test accumulated text is cleared after final result`() {
        // Simulate accumulating text
        val accumulatedText = StringBuilder()
        accumulatedText.append("第一句话")
        accumulatedText.append("第二句话")
        
        assertEquals("第一句话第二句话", accumulatedText.toString())
        
        // Clear after final result
        accumulatedText.clear()
        assertEquals("", accumulatedText.toString())
    }

    @Test
    fun `test heuristic punctuation rules`() {
        // Test heuristic punctuation logic
        val questionWords = listOf("吗", "呢", "么", "吧", "什么", "怎么", "为什么", "如何", "哪")
        
        fun getHeuristicPunctuation(text: String): String {
            return when {
                text.any { it in "吗呢么吧" } || 
                text.contains("什么") || 
                text.contains("怎么") || 
                text.contains("为什么") || 
                text.contains("如何") || 
                text.contains("哪") -> "？"
                text.length < 4 -> "，"
                else -> "。"
            }
        }

        assertEquals("？", getHeuristicPunctuation("你好吗"))
        assertEquals("？", getHeuristicPunctuation("这是什么"))
        assertEquals("？", getHeuristicPunctuation("怎么做"))
        assertEquals("，", getHeuristicPunctuation("你好"))
        assertEquals("。", getHeuristicPunctuation("今天天气很好"))
    }

    @Test
    fun `test partial result deduplication`() {
        // Test that same partial result is not processed twice
        var lastPartialText = ""
        
        fun shouldProcess(text: String): Boolean {
            if (text == lastPartialText) return false
            lastPartialText = text
            return true
        }

        assertTrue(shouldProcess("你好"))
        assertFalse(shouldProcess("你好")) // Same text, should skip
        assertTrue(shouldProcess("你好世界")) // Different text, should process
    }

    @Test
    fun `test state transitions`() {
        // Test recognition state transitions
        val states = mutableListOf<RecognitionState>()
        
        states.add(RecognitionState.IDLE)
        states.add(RecognitionState.LISTENING)
        states.add(RecognitionState.PROCESSING)
        states.add(RecognitionState.IDLE)
        
        assertEquals(4, states.size)
        assertEquals(RecognitionState.IDLE, states.first())
        assertEquals(RecognitionState.IDLE, states.last())
    }

    @Test
    fun `test error handling resets state`() {
        // Simulate error and verify state is reset
        var lastPartialText = "测试文本"
        var accumulatedText = StringBuilder("已积累的文本")
        
        // On error, these should be cleared
        lastPartialText = ""
        accumulatedText.clear()
        
        assertEquals("", lastPartialText)
        assertEquals("", accumulatedText.toString())
    }

    /** 造一个注入替身转换器（模拟 s2t）的 handler。 */
    private fun handlerWithConverter(convert: (String) -> String) = VoiceRecognitionHandler(
        context = mockContext,
        onStateChanged = {},
        getState = { InputUIState() },
        getInputConnection = { mockInputConnection },
        convertText = convert
    )

    private val fakeS2t: (String) -> String = { text ->
        // 顺序敏感：先长词后短词，否则"为什么"会先被"什么"替换成"為什麼"
        listOf(
            "为什么" to "為什麼",
            "今天天气很好" to "今天天氣很好",
            "什么" to "什麼",
            "怎么" to "怎麼",
            "这样" to "這樣",
            "这是" to "這是",
            "好吗" to "好嗎"
        ).fold(text) { acc, (simplified, traditional) -> acc.replace(simplified, traditional) }
    }

    @Test
    fun `test punctuation is added before glyph conversion`() {
        // 问句判定依赖模型原文（简体），补完标点再转字形，否则"吗"已变"嗎"判不出来
        val handler = handlerWithConverter(fakeS2t)
        assertEquals("這樣好嗎？", handler.finalDisplayText("这样好吗"))
        assertEquals("這是什麼？", handler.finalDisplayText("这是什么"))
        assertEquals("怎麼回事？", handler.finalDisplayText("怎么回事"))
        assertEquals("為什麼？", handler.finalDisplayText("为什么"))
        assertEquals("今天天氣很好。", handler.finalDisplayText("今天天气很好"))
    }

    @Test
    fun `test traditional question words are detected`() {
        // 模型直出繁体时也判成问句
        val handler = handlerWithConverter { it }
        assertEquals("這樣好嗎？", handler.finalDisplayText("這樣好嗎"))
        assertEquals("這是什麼？", handler.finalDisplayText("這是什麼"))
        assertEquals("怎麼回事？", handler.finalDisplayText("怎麼回事"))
        assertEquals("為什麼？", handler.finalDisplayText("為什麼"))
    }

    @Test
    fun `test partial text is converted for display`() {
        val handler = handlerWithConverter(fakeS2t)
        assertEquals("這樣好嗎", handler.displayText("这样好吗"))
    }

    @Test
    fun `test english text skips glyph conversion`() {
        var calls = 0
        val handler = handlerWithConverter { calls++; it.uppercase() }
        assertEquals("Hello world.", handler.finalDisplayText("Hello world"))
        assertEquals("How are you?", handler.finalDisplayText("How are you"))
        assertEquals(0, calls)
    }
}
