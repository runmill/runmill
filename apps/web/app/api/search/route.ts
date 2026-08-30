import { source } from '@/lib/source';
import { flexsearchFromSource } from 'fumadocs-core/search/flexsearch';

// Pre-render the search index as JSON for the browser's FlexSearch client.
export const revalidate = false;

export const { staticGET: GET } = flexsearchFromSource(source);
