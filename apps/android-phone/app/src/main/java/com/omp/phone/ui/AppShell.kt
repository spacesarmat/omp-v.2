package com.omp.phone.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier

import androidx.compose.ui.res.stringResource
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.core.FeatureHost
import com.omp.phone.core.Navigator
import com.omp.phone.core.Tab
import com.omp.phone.core.tabLabel
import com.omp.phone.design.tabletScaleFor
import com.omp.phone.ui.components.AppTopBar
import com.omp.phone.ui.components.BottomTabBar

/**
 * Shell of every root screen: top bar, one screen resolved from FeatureHost
 * against Navigator.currentPath, bottom tab bar.
 *
 * Compose state inside Navigator re-renders this shell when a tab is switched or
 * a details screen is pushed/popped. Back handling is the system Back (Android);
 * iOS shows the same state with a text control in the top bar.
 *
 * Safe-area pinning (docs/MOBILE_DESIGN.md): the Column applies
 * WindowInsets.safeDrawing, which excludes system bars, display cutouts and
 * the IME. The bottom tab bar is the last child, so it is pinned to the
 * bottom of the safe drawable area - directly above the phone's control
 * buttons (Android SafeArea, iPhone home indicator area) - and never overlaps
 * them. On iOS the same result comes from SwiftUI's safe-area layout
 * (AppShell.swift).
 */
@Composable
fun AppShell(
    navigator: Navigator,
    host: FeatureHost,
    modifier: Modifier = Modifier,
) {
    val tab = navigator.tab
    val path = navigator.currentPath
    val canGoBack = navigator.canGoBack

    // system Back pops the details stack; with an empty stack the handler is
    // disabled, so the platform exits the app as usual
    BackHandler(enabled = canGoBack) { navigator.back() }

    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)
        val availableWidth = maxWidth

        Surface(modifier = Modifier.fillMaxSize(), color = OmpTokens.OmpColor.bg) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .padding(OmpTokens.OmpLayout.screenPadding * scale),
            ) {
                AppTopBar(
                    title = shellTitle(tab, path != tab.path),
                    canGoBack = canGoBack,
                    scale = scale,
                )

                // The content area is height-bounded (weight) and stays capped at
                // layout.content-max-width; each screen owns its own scrolling
                // (verticalScroll column or a weighted LazyVerticalGrid), since
                // portrait height is variable (see docs/MOBILE_DESIGN.md).
                val screen = host.screen(path)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(top = OmpTokens.OmpSpace.s2 * scale),
                ) {
                    if (screen != null) {
                        val contentWidth = if (availableWidth <= OmpTokens.OmpLayout.contentMaxWidth) availableWidth else OmpTokens.OmpLayout.contentMaxWidth
                        Box(modifier = Modifier.width(contentWidth).fillMaxHeight()) {
                            screen.invoke(navigator)
                        }
                    }
                }

                // last child = pinned to the bottom of the safe area, above
                // the hardware controls
                BottomTabBar(
                    tabs = Tab.values().toList(),
                    selected = tab,
                    scale = scale,
                    onSelect = { next -> navigator.selectTab(next) },
                )
            }
        }
    }
}

/** Label of the top bar: name of the tab, or the details label above the stack. */
@Composable
private fun shellTitle(tab: Tab, details: Boolean): String =
    if (details) stringResource(R.string.details_title) else tabLabel(tab)
