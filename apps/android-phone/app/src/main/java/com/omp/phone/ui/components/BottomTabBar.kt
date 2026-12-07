package com.omp.phone.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import com.omp.design.mobile.OmpTokens
import com.omp.phone.core.Tab
import com.omp.phone.core.tabLabel
import com.omp.phone.design.metaStyle

/**
 * Bottom bar with the four tabs of the template: text labels only (no icons -
 * Android has no icon dependency and parity with iOS matters more), equal
 * widths, height from layout.tab-bar-height, so the touch target is met.
 *
 * AppShell places it as the last child inside WindowInsets.safeDrawing, which
 * pins the bar to the bottom of the safe drawable area - directly above the
 * phone's control buttons (Android SafeArea strip; iPhone home-indicator zone
 * on iOS) - and the border line marks that edge. Labels never sit over the
 * physical controls. Each tab exposes its active state to accessibility via
 * selected semantics, so TalkBack announces which tab is current.
 */
@Composable
fun BottomTabBar(
    tabs: List<Tab>,
    selected: Tab,
    scale: Float = 1f,
    modifier: Modifier = Modifier,
    onSelect: (Tab) -> Unit = {},
) {
    Row(
        modifier = modifier
            .selectableGroup()
            .fillMaxWidth()
            .height(OmpTokens.OmpLayout.tabBarHeight * scale)
            .background(OmpTokens.OmpColor.surface),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for (tab in tabs) {
            val isCurrent = tab == selected

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    .selectable(selected = isCurrent, role = Role.Tab, onClick = { onSelect(tab) }),
                contentAlignment = Alignment.Center,
            ) {
                if (isCurrent) {
                    // marker of the selected tab: accent gradient at the bottom
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(
                                Brush.verticalGradient(
                                    listOf(
                                        Color.Transparent,
                                        Color.Transparent,
                                        OmpTokens.OmpColor.accent,
                                    ),
                                ),
                            ),
                    )
                }

                Text(
                    text = tabLabel(tab),
                    style = metaStyle(),
                    color = if (isCurrent) OmpTokens.OmpColor.text else OmpTokens.OmpColor.textMuted,
                    modifier = Modifier.padding(bottom = OmpTokens.OmpSpace.s3 * scale),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
