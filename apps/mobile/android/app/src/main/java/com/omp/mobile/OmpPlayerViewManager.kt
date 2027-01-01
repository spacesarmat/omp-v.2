package com.omp.mobile

import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.ViewManagerDelegate
import com.facebook.react.viewmanagers.OmpPlayerViewManagerDelegate
import com.facebook.react.viewmanagers.OmpPlayerViewManagerInterface

/** Fabric view manager for the spike player surface. */
@OptIn(UnstableApi::class)
@ReactModule(name = OmpPlayerViewManager.NAME)
class OmpPlayerViewManager : SimpleViewManager<OmpPlayerView>(),
    OmpPlayerViewManagerInterface<OmpPlayerView> {

    private val delegate = OmpPlayerViewManagerDelegate(this)

    override fun getName(): String = NAME

    override fun getDelegate(): ViewManagerDelegate<OmpPlayerView> = delegate

    override fun createViewInstance(reactContext: ThemedReactContext): OmpPlayerView =
        OmpPlayerView(reactContext)

    override fun setActive(view: OmpPlayerView, value: Boolean) {
        view.setActive(value)
    }

    companion object {
        const val NAME = "OmpPlayerView"
    }
}
