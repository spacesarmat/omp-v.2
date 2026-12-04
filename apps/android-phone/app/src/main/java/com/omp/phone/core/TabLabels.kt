package com.omp.phone.core

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.omp.phone.R

/**
 * label for a tab: used by the bottom bar and the top bar of the shell
 * Strings live in res/values/strings.xml (Android convention).
 */
@Composable
fun tabLabel(tab: Tab): String =
    when (tab) {
        Tab.HOME -> stringResource(R.string.tab_home)
        Tab.SEARCH -> stringResource(R.string.tab_search)
        Tab.NEW -> stringResource(R.string.tab_new)
        Tab.LIBRARY -> stringResource(R.string.tab_library)
        Tab.SETTINGS -> stringResource(R.string.tab_settings)
    }
