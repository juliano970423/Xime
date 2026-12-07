package com.kingzcheung.xime.ui.keyboard

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.kingzcheung.xime.keyboard.ToolbarButtonItem

/**
 * 工具栏按钮图标统一渲染：内置按钮用 ImageVector 图标；
 * 插件按钮优先显示其资源图标（本地文件，coil 加载），无图标用 label 文字兜底。
 */
@Composable
fun ToolbarButtonIcon(
    item: ToolbarButtonItem,
    tint: Color,
    modifier: Modifier = Modifier,
    contentDescription: String? = null,
    fontSize: TextUnit = 16.sp,
    /** 方案开关等文字按钮的显示文案覆盖（不传则用 item.label）。 */
    textOverride: String? = null,
) {
    when (item) {
        is ToolbarButtonItem.Builtin -> Icon(
            imageVector = item.button.icon,
            contentDescription = contentDescription ?: item.label,
            tint = tint,
            modifier = modifier,
        )
        is ToolbarButtonItem.SchemeSwitch -> Box(modifier = modifier, contentAlignment = Alignment.Center) {
            Text(
                text = textOverride?.takeIf { it.isNotBlank() } ?: item.label,
                color = tint,
                fontSize = fontSize,
                // 文字按钮与线条图标视觉等重：图标是 TwoTone 粗线条，纯 Regular 文字显细一截
                fontWeight = FontWeight.SemiBold,
                lineHeight = fontSize,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
                // 中文墨区偏上：行盒按拉丁基线居中（含 p/g/y 的下伸部），汉字实际偏高约 1dp，往下补
                modifier = Modifier.offset(y = 1.dp),
            )
        }
        is ToolbarButtonItem.Plugin -> {
            val context = LocalContext.current
            val icon = item.icon
            when {
                icon?.assetName != null -> AsyncImage(
                    model = ImageRequest.Builder(context)
                        .data(icon.assetName)
                        .crossfade(true)
                        .build(),
                    contentDescription = contentDescription ?: item.label,
                    modifier = modifier,
                    contentScale = androidx.compose.ui.layout.ContentScale.Fit,
                )
                else -> Box(modifier = modifier, contentAlignment = Alignment.Center) {
                    Text(
                        text = icon?.text ?: item.label,
                        color = tint,
                        fontSize = fontSize,
                        fontWeight = FontWeight.SemiBold,
                        lineHeight = fontSize,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.Center,
                    )
                }
            }
        }
    }
}