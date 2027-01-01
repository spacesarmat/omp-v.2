package com.omp.mobile

import android.content.Context
import android.graphics.Color
import android.view.Gravity
import android.view.SurfaceView
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView

/**
 * Player host for the spike: a SurfaceView for video plus a TextView overlay
 * that draws the cues sent by ExoPlayer's onCues callback.
 */
class OmpPlayerView(context: Context) : FrameLayout(context) {
    private var attachedActive = false
    val videoSurface: SurfaceView = SurfaceView(context)

    private val cueView: TextView = TextView(context).apply {
        setTextColor(Color.WHITE)
        setBackgroundColor(Color.argb(160, 0, 0, 0))
        textSize = 16f
        gravity = Gravity.CENTER
        setPadding(12, 6, 12, 6)
        visibility = GONE
    }

    init {
        addView(
            videoSurface,
            LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        addView(
            cueView,
            LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                setMargins(16, 16, 16, 32)
            },
        )
    }

    fun setCueText(text: String) {
        if (text.isEmpty()) {
            cueView.visibility = GONE
            cueView.text = ""
        } else {
            cueView.text = text
            cueView.visibility = VISIBLE
        }
    }

    fun setActive(active: Boolean) {
        val wasActive = attachedActive
        attachedActive = active
        if (active) {
            OmpPlayerViewHolder.setSurfaceView(this)
        } else if (wasActive) {
            OmpPlayerViewHolder.setSurfaceView(null)
            setCueText("")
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
