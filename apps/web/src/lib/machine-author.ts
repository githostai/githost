/**
 * A page's call without a commit's author, which only the Account says (auth's committedBy): a route that forgot to
 * would have the machine refuse the commit, and never have it carry a name the page chose.
 */
export function withoutAuthor(request: Request): Request {
  const url = new URL(request.url);
  if (
    !url.searchParams.has("author_name") &&
    !url.searchParams.has("author_email")
  )
    return request;
  url.searchParams.delete("author_name");
  url.searchParams.delete("author_email");
  return new Request(url, request);
}
