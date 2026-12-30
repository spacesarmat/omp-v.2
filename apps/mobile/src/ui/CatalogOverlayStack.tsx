// Shared catalog overlay stack renderer (owner 2026-12-30): one component for
// the catalog tab and the «Моё» tab. Renders the detail/person/collection
// layers of a BackStackState (top layer takes input, lower layers stay mounted
// behind it during the swipe transition). The parent owns the stack state and
// the TMDB client.
import { useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { CatalogDetailScreen, type DetailDeps } from './CatalogDetailScreen';
import { PersonDetailScreen } from './PersonDetailScreen';
import { CollectionScreen } from './CollectionScreen';
import type { BackStackEntry } from './catalog-stack';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import type { DetailCollection } from '../data/tmdb-details';
import type { PersonCard } from '../data/tmdb-people';

export function CatalogOverlayStack(props: {
  entries: BackStackEntry[];
  client: TmdbClient;
  deps: DetailDeps;
  /** Height of the Home header block above the screen: the layer starts this
   * far higher so the card covers the whole screen (0 on the Home root). */
  topInset?: number;
  /** Close ONE entry (the layer that finished its exit animation). */
  onClose: (entry: BackStackEntry) => void;
  onOpenChip: (chip: Chip) => void;
  onOpenPerson: (person: PersonCard) => void;
  onOpenCollection: (collection: DetailCollection) => void;
  onSelectGenre: (kind: MediaKind, genreId: number) => void;
}) {
  const {
    entries,
    client,
    deps,
    topInset = 0,
    onClose,
    onOpenChip,
    onOpenPerson,
    onOpenCollection,
    onSelectGenre,
  } = props;
  // Entry whose close animation is running: new pushes are ignored until its
  // exit completes, so an exiting layer can never sit under a newer one.
  const closingRef = useRef<Set<BackStackEntry>>(new Set());
  const canPush = () => closingRef.current.size === 0;
  return (
    <>
      {entries.map((entry, index) => {
        const isTop = index === entries.length - 1;
        const entryKey =
          entry.kind === 'chip'
            ? entry.chip.key
            : entry.kind === 'person'
              ? entry.person.key
              : 'collection:' + String(entry.collection.id);
        return (
          <View
            // A chip/person switch remounts the screen (fresh title state);
            // the index keeps lower layers mounted while a new layer is pushed.
            key={String(index) + ':' + entryKey}
            style={[styles.layer, { top: -topInset }]}
            pointerEvents={isTop ? 'auto' : 'none'}
            importantForAccessibility={isTop ? 'auto' : 'no-hide-descendants'}
            accessibilityElementsHidden={!isTop}
          >
            {entry.kind === 'chip' ? (
              <CatalogDetailScreen
                chip={entry.chip}
                client={client}
                deps={deps}
                onOpenChip={(chip) => {
                  if (canPush()) onOpenChip(chip);
                }}
                onOpenPerson={(person) => {
                  if (canPush()) onOpenPerson(person);
                }}
                onOpenCollection={(collection) => {
                  if (canPush()) onOpenCollection(collection);
                }}
                onSelectGenre={(kind, genreId) => {
                  if (canPush()) onSelectGenre(kind, genreId);
                }}
                active={isTop}
                onClose={() => {
                  closingRef.current.delete(entry);
                  onClose(entry);
                }}
                onCloseStart={() => closingRef.current.add(entry)}
              />
            ) : entry.kind === 'person' ? (
              <PersonDetailScreen
                person={entry.person}
                client={client}
                onOpenChip={(chip) => {
                  if (canPush()) onOpenChip(chip);
                }}
                active={isTop}
                onClose={() => {
                  closingRef.current.delete(entry);
                  onClose(entry);
                }}
                onCloseStart={() => closingRef.current.add(entry)}
              />
            ) : (
              <CollectionScreen
                collection={entry.collection}
                client={client}
                onOpenChip={(chip) => {
                  if (canPush()) onOpenChip(chip);
                }}
                active={isTop}
                onClose={() => {
                  closingRef.current.delete(entry);
                  onClose(entry);
                }}
                onCloseStart={() => closingRef.current.add(entry)}
              />
            )}
          </View>
        );
      })}
    </>
  );
}

const styles = StyleSheet.create({
  layer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
});
