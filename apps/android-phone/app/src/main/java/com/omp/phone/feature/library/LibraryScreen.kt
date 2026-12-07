package com.omp.phone.feature.library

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
 * Saved titles as a grid: two columns on a phone, four on a tablet (see
 * docs/MOBILE_DESIGN.md). A saved id that left the catalog renders through
 * EmptyState with danger = true, so the error state is reachable here too.
 */
@Composable
fun LibraryScreen(
    catalog: CatalogRepository,
    navigator: Navigator,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)
        val columns = if (isTabletWidth(maxWidth)) 4 else 2
        val saved = catalog.savedTitles()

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
                title = stringResource(R.string.library_saved),
                scale = scale,
                counter = saved.size,
            )

            if (saved.isEmpty()) {
                EmptyState(
                    title = stringResource(R.string.library_empty_title),
                    description = stringResource(R.string.library_empty_hint),
                    scale = scale,
                )
            } else {
                LazyVerticalGrid(
                    columns = GridCells.Fixed(columns),
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    contentPadding = PaddingValues(bottom = OmpTokens.OmpSpace.s2 * scale),
                ) {
                    items(saved) { item ->
                        libraryCell(item, catalog, navigator, scale)
                    }
                }
            }
        }
    }
}

/** one grid cell: a card when the title is still in the catalog, otherwise the error block */
@Composable
private fun libraryCell(
    item: Title,
    catalog: CatalogRepository,
    navigator: Navigator,
    scale: Float,
) {
    if (catalog.title(item.id) != null) {
        MediaCard(
            item = item,
            scale = scale,
            modifier = Modifier
                .fillMaxWidth()
                .padding(OmpTokens.OmpSpace.s2 * scale),
            onSelect = { target -> navigator.open("details", target.id) },
        )
    } else {
        // the saved id no longer resolves in the catalog: this is the error state of
        // the screen, so it renders as a block (EmptyState), not as a 16:9/2:3 card
        EmptyState(
            title = item.name,
            description = stringResource(R.string.library_missing),
            danger = true,
            scale = scale,
        )
    }
}
