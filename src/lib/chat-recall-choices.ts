// GH #205: what Settings offers for recall in long chats. Own file, so the
// settings catalog can name them without loading the embedding code.

/** How many pieces one turn may bring back. 4 is the default. */
export const RECALL_DEPTH_CHOICES = [2, 4, 8, 12] as const

/** How long one recalled piece is, in characters. 1200 is the default. */
export const RECALL_PIECE_CHOICES = [600, 1200, 2400] as const
