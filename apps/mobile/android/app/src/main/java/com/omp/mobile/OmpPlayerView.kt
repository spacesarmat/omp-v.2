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
            layoutCue()
        }
    }

    /**
     * Fabric does not re-run the layout pass when a child view asks for it, so
     * the cue overlay is measured and placed here instead of in onLayout.
     */
    private fun layoutCue() {
        if (cueView.visibility != VISIBLE || width == 0 || height == 0) return
        val marginH = 16
        val marginBottom = 32
        val widthSpec = MeasureSpec.makeMeasureSpec(
            (width - marginH * 2).coerceAtLeast(0),
            MeasureSpec.EXACTLY,
        )
        val heightSpec = MeasureSpec.makeMeasureSpec(height, MeasureSpec.AT_MOST)
        cueView.measure(widthSpec, heightSpec)
        val cueHeight = cueView.measuredHeight
        val top = (height - marginBottom - cueHeight).coerceAtLeast(0)
        cueView.layout(marginH, top, width - marginH, top + cueHeight)
    }

    fun setActive(active: Boolean) {
        val wasActive = attachedActive
        attachedActive = active
        if (active) {
            OmpPlayerViewHolder.setSurfaceView(this)
            layoutCue()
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

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        layoutCue()
    }

    override fun onDetachedFromWindow() {
        if (attachedActive) {
            OmpPlayerViewHolder.setSurfaceView(null)
        }
        super.onDetachedFromWindow()
    }
}
