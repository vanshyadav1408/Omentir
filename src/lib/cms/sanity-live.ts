// false: the site shows content/cms/*.json only and asks Sanity for nothing.
// true: the running site also picks up Studio edits within 5 minutes.
//
// Off until the plan's quota resets on 1 January 2027. Before turning it on,
// copy the edits made in content/cms since 21 December 2026 into Sanity
// (`git log 0021e0e..HEAD -- content/cms`), or Sanity's older text replaces them.
export const SANITY_LIVE = false;
