package com.omp.phone.core

import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf

/** Navigation state: current tab + stack of details screens above it. */
enum class Tab(val path: String) {
    HOME("home"),
    SEARCH("search"),
    NEW("new"),
    LIBRARY("library"),
    SETTINGS("settings")
}

/** Route in the overlay stack: path + optional argument (details gets the title id). */
data class AppRoute(
    val path: String,
    val arg: String? = null,
)

/**
 * Navigation state: current tab + stack of details screens above it.
 *
 * Own implementation (no Navigation Compose dependency allowed): both fields are
 * Compose state, so switching a tab or push/pop of details re-renders AppShell,
 * which then looks up `host.screen(currentPath)`.
 */
class Navigator {

    private val tabState: MutableState<Tab> = mutableStateOf(Tab.HOME)
    private val stackState: MutableState<List<AppRoute>> = mutableStateOf(emptyList())

    var tab: Tab
        get() = tabState.value
        set(next: Tab) {
            tabState.value = next
        }

    /** From the bottom bar: choose a root screen and drop any details above it. */
    fun selectTab(next: Tab) {
        tabState.value = next
        stackState.value = emptyList()
    }

    /** From a card: push details above the current tab. */
    fun open(path: String, arg: String? = null) {
        stackState.value = stackState.value + AppRoute(path = path, arg = arg)
    }

    /** Pop the top route. False when only a tab remains (system Back then exits). */
    fun back(): Boolean {
        if (stackState.value.isEmpty()) return false
        stackState.value = stackState.value.take(stackState.value.size - 1)
        return true
    }

    val canGoBack: Boolean
        get() = stackState.value.isNotEmpty()

    val currentPath: String
        get() = stackState.value.lastOrNull()?.path ?: tabState.value.path

    val currentArg: String?
        get() = stackState.value.lastOrNull()?.arg
}
