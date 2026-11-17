import assert from "node:assert/strict";
import test from "node:test";

// Configuration comes from the environment ahead of .env, and the token
// response repeats the refresh token so nothing is written back to disk.
process.env.QUICKBOOKS_CLIENT_ID = "id";
process.env.QUICKBOOKS_CLIENT_SECRET = "secret";
process.env.QUICKBOOKS_REFRESH_TOKEN = "refresh";
process.env.QUICKBOOKS_REALM_ID = "123";
process.env.QUICKBOOKS_ENVIRONMENT = "sandbox";

const { createQboClient } = await import("../nimbusstack/qbo-client.mjs");

function recordingFetch() {
  const urls = [];
  globalThis.fetch = async (url) => {
    const body = String(url).includes("oauth2")
      ? { access_token: "token", expires_in: 3600, refresh_token: "refresh" }
      : { BatchItemResponse: [] };
    if (!String(url).includes("oauth2")) urls.push(String(url));
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return urls;
}

test("a batch sent with a requestid carries it on the URL", async () => {
  const urls = recordingFetch();
  const qb = createQboClient();
  await new Promise((resolve) => qb.batch([], resolve, { requestId: "abc-123" }));
  assert.match(urls[0], /\/v3\/company\/123\/batch\?requestid=abc-123&minorversion=/);
});

test("a single POST sent with a requestid carries it on the URL", async () => {
  const urls = recordingFetch();
  const qb = createQboClient();
  await qb.post("creditcardpayment", {}, { requestId: "r-1" });
  assert.match(urls[0], /\/creditcardpayment\?requestid=r-1&minorversion=/);
});

test("without a requestid the URL is unchanged", async () => {
  const urls = recordingFetch();
  const qb = createQboClient();
  await new Promise((resolve) => qb.batch([], resolve));
  assert.doesNotMatch(urls[0], /requestid/);
});

// The creditcardpayment endpoint rejects every JSON body it is given, so
// that one entity posts as XML — see entityToXml's comment for what was
// tried. These cover the two places the XML shape is not a mechanical
// translation of the JSON one.
const { entityToXml, parseXmlCreate } = await import("../nimbusstack/qbo-client.mjs");

test("a reference serializes as element text with name as an attribute", () => {
  const xml = entityToXml("CreditCardPaymentTxn", {
    CurrencyRef: { value: "USD" },
    BankAccountRef: { value: "42", name: "Checking & Co" },
    Amount: 16240.55,
    TxnDate: "2026-04-05",
    PrivateNote: undefined,
  });
  assert.equal(
    xml,
    '<CreditCardPaymentTxn xmlns="http://schema.intuit.com/finance/v3">' +
      "<CurrencyRef>USD</CurrencyRef>" +
      '<BankAccountRef name="Checking &amp; Co">42</BankAccountRef>' +
      "<Amount>16240.55</Amount>" +
      "<TxnDate>2026-04-05</TxnDate>" +
      "</CreditCardPaymentTxn>"
  );
});

test("a created record reads back under the name QBO answered with", () => {
  const created = parseXmlCreate(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<IntuitResponse xmlns="http://schema.intuit.com/finance/v3" time="2026-09-24T02:38:16.694-07:00">' +
      '<CreditCardPaymentTxn domain="QBO" sparse="false"><Id>10997</Id><SyncToken>0</SyncToken>' +
      "<Amount>1.01</Amount></CreditCardPaymentTxn></IntuitResponse>"
  );
  assert.deepEqual(created, { CreditCardPaymentTxn: { Id: "10997", SyncToken: "0" } });
});

test("a response with no entity in it yields no id rather than a wrong one", () => {
  assert.deepEqual(parseXmlCreate("<IntuitResponse></IntuitResponse>"), {});
});

test("a single XML POST carries its requestid on the URL", async () => {
  const urls = [];
  globalThis.fetch = async (url) => {
    if (String(url).includes("oauth2")) {
      return new Response(JSON.stringify({ access_token: "token", expires_in: 3600, refresh_token: "refresh" }), { status: 200 });
    }
    urls.push(String(url));
    return new Response(
      '<IntuitResponse><CreditCardPaymentTxn><Id>7</Id><SyncToken>0</SyncToken></CreditCardPaymentTxn></IntuitResponse>',
      { status: 200 }
    );
  };
  const qb = createQboClient();
  const created = await qb.postXml("creditcardpayment", "CreditCardPaymentTxn", { Amount: 1 }, { requestId: "x-9" });
  assert.match(urls[0], /\/creditcardpayment\?requestid=x-9&minorversion=/);
  assert.deepEqual(created, { CreditCardPaymentTxn: { Id: "7", SyncToken: "0" } });
});
