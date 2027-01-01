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
 * that draws the cues sent by ExoPlayer's onCues callback. The SurfaceView
 * surface stays behind the window, so the TextView is drawn above the video.
 */
class OmpPlayerView(context: Context) : FrameLayout(context) {
    private var attachedActive = false
    val videoSurface: SurfaceView = SurfaceView(context)

    private val density = resources.displayMetrics.density
    private val marginH = (16 * density).toInt()
    private val marginBottom = (32 * density).toInt()

    private val cueView: TextView = TextView(context).apply {
        setTextColor(Color.WHITE)
        setBackgroundColor(Color.argb(160, 0, 0, 0))
        textSize = 16f
        gravity = Gravity.CENTER
        val padH = (12 * density).toInt()
        val padV = (6 * density).toInt()
        setPadding(padH, padV, padH, padV)
        visibility = GONE
    }

    init {
        addView(
            videoSurface,
            LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        addView(
            cueView,
            LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT),
        )
    }

    fun setCueText(text: String) {
        if (text.isEmpty()) {
            cueView.visibility = GONE
            cueView.text = ""
            return
        }
        cueView.text = text
        cueView.visibility = VISIBLE
        layoutCue()
    }

    /**
     * Fabric does not re-run the layout pass when a child view asks for it, so
     * the cue overlay is measured and placed here instead of in onLayout.
     */
    private fun layoutCue() {
        if (cueView.visibility != VISIBLE) return
        val availableWidth = width - marginH * 2
        val availableHeight = height - marginBottom
        if (availableWidth <= 0 || availableHeight <= 0) return
        cueView.measure(
            MeasureSpec.makeMeasureSpec(availableWidth, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(availableHeight, MeasureSpec.AT_MOST),
        )
        val cueHeight = cueView.measuredHeight
        val top = availableHeight - cueHeight
        cueView.layout(marginH, top, marginH + availableWidth, top + cueHeight)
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
