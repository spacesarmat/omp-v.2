package com.omp.phone.feature.search

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.core.Navigator
import com.omp.phone.data.CatalogRepository
import com.omp.phone.design.isTabletWidth
import com.omp.phone.design.tabletScaleFor
import com.omp.phone.ui.components.Chip
import com.omp.phone.ui.components.EmptyState
import com.omp.phone.ui.components.MediaCard
import com.omp.phone.ui.components.SectionHeader

@Composable
fun SearchScreen(
    catalog: CatalogRepository,
    navigator: Navigator,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)
        val columns = if (isTabletWidth(maxWidth)) 4 else 2
        val all = catalog.search("")
        val genres = all.mapNotNull { item -> item.genre }.distinct().sorted()
        val query = remember { mutableStateOf("") }
        val picked = remember { mutableStateOf(listOf<String>()) }
        val results = catalog.search(query.value).filter { item ->
            picked.value.isEmpty() || picked.value.any { genre -> item.genre == genre }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(
                    horizontal = OmpTokens.OmpLayout.screenPadding * scale,
                    vertical = OmpTokens.OmpSpace.s5 * scale,
                ),
            verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap * scale),
        ) {
            TextField(
                value = query.value,
                onValueChange = { query.value = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = { Text(stringResource(R.string.search_field_hint)) },
                singleLine = true,
            )

            SectionHeader(title = stringResource(R.string.search_filters), scale = scale)

            for (chunk in genres.chunked(3)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2 * scale),
                ) {
                    for (genre in chunk) {
                        Chip(
                            label = genre,
                            selected = picked.value.contains(genre),
                            scale = scale,
                            onToggle = {
                                picked.value =
                                    if (picked.value.contains(genre)) picked.value - genre
                                    else picked.value + genre
                            },
                        )
                    }
                }
            }

            SectionHeader(
                title = stringResource(R.string.search_results),
                scale = scale,
                counter = results.size,
            )

            if (results.isEmpty()) {
                EmptyState(
                    title = stringResource(R.string.search_empty_title),
                    description = stringResource(R.string.search_empty_hint),
                    scale = scale,
                )
            } else {
                LazyVerticalGrid(
                    columns = GridCells.Fixed(columns),
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    contentPadding = PaddingValues(bottom = OmpTokens.OmpSpace.s2 * scale),
                ) {
                    items(results) { item ->
                        MediaCard(
                            item = item,
                            scale = scale,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(OmpTokens.OmpSpace.s2 * scale),
                            onSelect = { target -> navigator.open("details", target.id) },
                        )
                    }
                }
            }
        }
    }
}
