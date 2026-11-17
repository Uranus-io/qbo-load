// Paged QBO query helper.
//
// QBO caps a single query response at 1000 rows (`maxresults`), and silently
// returns only that first page — there is no error and no truncation flag.
// The original bootstrap issued `select * from Customer maxresults 1000`
// against a 5000-customer dataset, so 4000 customers were invisible to
// existing-record matching: every one of them then failed the live load with
// "Duplicate Name Exists", and every invoice/payment referencing them
// cascaded into a build error. Any full-entity read has to page.
const PAGE_SIZE = 1000;

// QBO's STARTPOSITION is 1-based. A page shorter than PAGE_SIZE is the last
// one; an exactly-full final page costs one extra empty request, which is
// the price of not guessing.
export async function queryAll(qb, entity, { where = "", pageSize = PAGE_SIZE, onPage } = {}) {
  const filter = where ? ` where ${where}` : "";
  const out = [];
  let start = 1;
  for (;;) {
    const response = await qb.query(
      `select * from ${entity}${filter} startposition ${start} maxresults ${pageSize}`
    );
    const page = response?.QueryResponse?.[entity] || [];
    out.push(...page);
    if (onPage) onPage({ entity, received: page.length, total: out.length });
    if (page.length < pageSize) return out;
    start += page.length;
  }
}

// `select count(*)` returns a scalar totalCount instead of rows, so a count
// never needs paging no matter how large the collection is.
export async function countOf(qb, entity, where = "") {
  const filter = where ? ` where ${where}` : "";
  const response = await qb.query(`select count(*) from ${entity}${filter}`);
  return Number(response?.QueryResponse?.totalCount ?? 0);
}
