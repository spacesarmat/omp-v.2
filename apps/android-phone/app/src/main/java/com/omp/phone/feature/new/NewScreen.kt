package com.omp.phone.feature.new

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.core.Navigator
import com.omp.phone.data.CatalogRepository
import com.omp.phone.data.Title
import com.omp.phone.design.isTabletWidth
import com.omp.phone.design.tabletScaleFor
import com.omp.phone.ui.components.EmptyState
import com.omp.phone.ui.components.MediaCard
import com.omp.phone.ui.components.SectionHeader

/**
 * Newest-first list of the whole catalog: two columns on a phone, four on a
 * tablet (see docs/MOBILE_DESIGN.md). Ordering key is Title.year descending —
 * until a real release-date source appears this is honest demo ordering.
 */
@Composable
fun NewScreen(
    catalog: CatalogRepository,
    navigator: Navigator,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)
        val columns = if (isTabletWidth(maxWidth)) 4 else 2
        val all = catalog.allTitles()

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(
                    horizontal = OmpTokens.OmpLayout.screenPadding * scale,
                    vertical = OmpTokens.OmpSpace.s5 * scale,
                ),
            verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap * scale),
        ) {
            SectionHeader(
                title = stringResource(R.string.new_title),
                scale = scale,
                counter = all.size,
            )

            if (all.isEmpty()) {
                EmptyState(
                    title = stringResource(R.string.new_empty_title),
                    description = stringResource(R.string.new_empty_hint),
                    scale = scale,
                )
            } else {
                LazyVerticalGrid(
                    columns = GridCells.Fixed(columns),
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    contentPadding = PaddingValues(bottom = OmpTokens.OmpSpace.s2 * scale),
                ) {
                    items(all) { item ->
                        newCell(item, catalog, navigator, scale)
                    }
                }
            }
        }
    }
}

/** one grid cell: a card; onSelect pushes details above the tabs (same as everywhere). */
@Composable
private fun newCell(
    item: Title,
    catalog: CatalogRepository,
    navigator: Navigator,
    scale: Float,
) {
    MediaCard(
        item = item,
        scale = scale,
        modifier = Modifier
            .fillMaxWidth()
            .padding(OmpTokens.OmpSpace.s2 * scale),
        onSelect = { target -> navigator.open("details", target.id) },
    )
}
