export type SearchProvider = "keenable" | "tavily" | "exa" | "parallel" | "choir";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string;
  score?: number;
  rawContent?: string;
  /** Where the result came from: a web provider or the Choir corpus. */
  source?: "web" | "choir";
  /** Choir corpus citation metadata, when the result is a published work. */
  citation?: {
    publication_id: string;
    publication_version_id: string;
    source_id?: string;
    span_id?: string;
    content_hash?: string;
    source_revision_hash?: string;
  };
}

export interface SearchOptions {
  limit?: number;
  provider?: SearchProvider;
  apiKey?: string;
  includeRawContent?: boolean;
}

export interface FetchedPage {
  url: string;
  title?: string;
  content: string;
  contentSha256: string;
  fetchedAt: string;
  /** "search" when the text is a search result's snippet or content, not the fetched page. */
  source?: "fetch" | "search";
  /** The page's main content as Markdown, for the reader view; quotes are checked against `content`. */
  readerMarkdown?: string;
}
