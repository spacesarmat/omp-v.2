package com.omp.phone.feature.details

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.core.Navigator
import com.omp.phone.data.CatalogRepository
import com.omp.phone.data.Title
import com.omp.phone.design.bodyStyle
import com.omp.phone.design.labelStyle
import com.omp.phone.design.metaStyle
import com.omp.phone.design.titleStyle
import com.omp.phone.design.tabletScaleFor
import com.omp.phone.ui.components.ActionButton
import com.omp.phone.ui.components.ActionVariant
import com.omp.phone.ui.components.EmptyState
import com.omp.phone.ui.components.MediaCard
import com.omp.phone.ui.components.SectionHeader
import com.omp.phone.ui.components.SkeletonCard

/**
 * Details of one title, resolved from Navigator.currentArg:
 * hero 16:9 -> name -> meta (year | genre | rating/10) -> two actions -> description
 * -> episodes (when the title is a series) -> row "Similar titles".
 *
 * States: loading (hero is a skeleton until Load is tapped), error (currentArg does
 * not resolve in the catalog — reachable from saved ids that left the catalog).
 */
@Composable
fun DetailsScreen(
    catalog: CatalogRepository,
    navigator: Navigator,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)
        val ready = remember { mutableStateOf(false) }
        val item = catalog.title(navigator.currentArg ?: "")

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
            if (item == null) {
                EmptyState(
                    title = stringResource(R.string.details_missing_title),
                    description = stringResource(R.string.details_missing_text),
                    danger = true,
                    scale = scale,
                )
            } else {
                if (ready.value) {
                    MediaCard(
                        item = item,
                        wide = true,
                        scale = scale,
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    SkeletonCard(
                        wide = true,
                        scale = scale,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                Text(
                    text = item.name,
                    style = titleStyle(),
                    color = OmpTokens.OmpColor.text,
                )

                Text(
                    text = metaLine(item),
                    style = metaStyle(),
                    color = OmpTokens.OmpColor.textMuted,
                )

                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s3 * scale),
                ) {
                    ActionButton(
                        label = stringResource(R.string.details_action_play),
                        scale = scale,
                        enabled = ready.value,
                        onClick = {},
                    )
                    ActionButton(
                        label = stringResource(R.string.details_action_save),
                        scale = scale,
                        variant = ActionVariant.SECONDARY,
                        onClick = { catalog.toggleSaved(item.id) },
                    )
                }

                Text(
                    text = item.description,
                    modifier = Modifier.fillMaxWidth(),
                    style = bodyStyle(),
                    color = OmpTokens.OmpColor.textMuted,
                )

                if (item.isSeries) {
                    SectionHeader(title = stringResource(R.string.details_episodes), scale = scale)
                    DetailsTape(
                        items = catalog.episodes(item.id),
                        scale = scale,
                        onSelect = {},
                    )
                }

                SectionHeader(title = stringResource(R.string.details_similar), scale = scale)
                val similar = catalog.similar(item.id)
                if (similar.isEmpty()) {
                    Text(
                        text = stringResource(R.string.details_similar_empty),
                        style = labelStyle(),
                        color = OmpTokens.OmpColor.textMuted,
                    )
                } else {
                    DetailsTape(
                        items = similar,
                        scale = scale,
                        onSelect = { target -> navigator.open("details", target.id) },
                    )
                }

                if (!ready.value) {
                    SectionHeader(
                        title = stringResource(R.string.details_loading),
                        scale = scale,
                        actionLabel = stringResource(R.string.action_load),
                        onAction = { ready.value = true },
                    )
                }
            }
        }
    }
}

/** horizontal tape of cards inside details (episodes / similar), without a heading */
@Composable
private fun DetailsTape(
    items: List<Title>,
    scale: Float,
    onSelect: (Title) -> Unit,
) {
    LazyRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s3 * scale),
    ) {
        itemsIndexed(items) { index, item ->
            MediaCard(
                item = item,
                scale = scale,
                modifier = Modifier.width(OmpTokens.OmpLayout.cardWidth * scale),
                onSelect = { target -> onSelect(target) },
            )
        }
    }
}

/** meta line: year | genre | "<rating> of 10" (missing parts are skipped) */
@Composable
private fun metaLine(item: Title): String {
    val join = stringResource(R.string.details_meta_join)
    val parts = listOfNotNull(
        item.year,
        item.genre,
        item.rating?.let { stringResource(R.string.details_rating, it) },
    )
    return parts.joinToString(join)
}
