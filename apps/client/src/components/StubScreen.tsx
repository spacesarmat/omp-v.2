// Stub screen (app shell plan Task 6). Placeholder for the four Phase 3+
// screens (catalog, new, mine, remote): title + localized "in development"
// body. Real screens replace this component per their TZs; the catalog
// screen belongs to the catalog workstream and must not grow here.

export interface StubScreenProps {
  title: string;
  body: string;
}

export function StubScreen(props: StubScreenProps) {
  return (
    <section class="omp-screen omp-screen--stub">
      <h1 class="omp-screen__title">{props.title}</h1>
      <p class="omp-screen__body">{props.body}</p>
    </section>
  );
}