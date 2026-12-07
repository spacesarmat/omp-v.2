package com.omp.phone.feature.profile

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.omp.design.mobile.OmpTokens
import com.omp.phone.BuildInfo
import com.omp.phone.R
import com.omp.phone.core.Navigator
import com.omp.phone.design.bodyStyle
import com.omp.phone.design.labelStyle
import com.omp.phone.design.titleStyle
import com.omp.phone.design.tabletScaleFor
import com.omp.phone.ui.components.SectionHeader

/**
 * Placeholder profile: avatar placeholder (no images in the template), name and
 * a list of items (About the app, Settings, Log out) plus the app version, which
 * comes from build info injected by Gradle — never a literal in code.
 */
@Composable
fun ProfileScreen(
    navigator: Navigator,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(
                    horizontal = OmpTokens.OmpLayout.screenPadding * scale,
                    vertical = OmpTokens.OmpSpace.s5 * scale,
                ),
            verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap * scale),
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2 * scale),
            ) {
                // avatar placeholder: token surface, no image assets
                Surface(
                    modifier = Modifier
                        .width(OmpTokens.OmpSpace.s7 * scale)
                        .height(OmpTokens.OmpSpace.s7 * scale),
                    color = OmpTokens.OmpColor.surfaceRaised,
                    shape = RoundedCornerShape(OmpTokens.OmpRadius.pill),
                ) {}

                Text(
                    text = stringResource(R.string.profile_name),
                    style = titleStyle(),
                    color = OmpTokens.OmpColor.text,
                )
            }

            SectionHeader(title = stringResource(R.string.profile_app_title), scale = scale)
            profileItem(stringResource(R.string.profile_app_text), scale)

            SectionHeader(title = stringResource(R.string.profile_settings_title), scale = scale)
            profileItem(stringResource(R.string.profile_settings_text), scale)

            SectionHeader(title = stringResource(R.string.profile_exit_title), scale = scale)
            profileItem(stringResource(R.string.profile_exit_text), scale)

            Text(
                text = "${stringResource(R.string.profile_version_label)} ${appVersion()}",
                style = labelStyle(),
                color = OmpTokens.OmpColor.textMuted,
            )
        }
    }
}

@Composable
private fun profileItem(text: String, scale: Float) {
    Text(
        text = text,
        modifier = Modifier.fillMaxWidth(),
        style = bodyStyle(),
        color = OmpTokens.OmpColor.textMuted,
    )
}

/** version from build info (injected by Gradle); "dev" when not injected */
private fun appVersion(): String = BuildInfo.version
