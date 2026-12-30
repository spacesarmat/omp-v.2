// Shared TMDB page rules for the mobile catalog feeds (discover, people,
// search): TmdbResult carries no total_pages, so "has more" = full page
// of 20; hard cap 25 pages (500 cards) keeps a feed bounded.
export const TRENDING_PAGE_SIZE = 20;
export const TRENDING_MAX_PAGES = 25;
