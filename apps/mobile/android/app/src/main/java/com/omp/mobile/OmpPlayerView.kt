package com.omp.mobile

import android.content.Context
import android.view.SurfaceView

/** Plain SurfaceView host for the spike ExoPlayer video output. */
class OmpPlayerView(context: Context) : SurfaceView(context) {
    private var attachedActive = false

    fun setActive(active: Boolean) {
        val wasActive = attachedActive
        attachedActive = active
        if (active) {
            OmpPlayerViewHolder.setSurfaceView(this)
        } else if (wasActive) {
            OmpPlayerViewHolder.setSurfaceView(null)
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (attachedActive) {
            OmpPlayerViewHolder.setSurfaceView(this)
        }
    }

    override fun onDetachedFromWindow() {
        if (attachedActive) {
            OmpPlayerViewHolder.setSurfaceView(null)
        }
        super.onDetachedFromWindow()
    }

}
