import { describe, expect, it } from "vitest";

import {
  CatalogVariableError,
  hasCatalogRefs,
  maskCatalogRefs,
  renderDeep,
  renderTemplate,
  UNRENDERED_KEYS,
  type PaymentMethod,
  type Product,
  type RenderContext,
} from "./variables";
import { parsePrice, suggestCode } from "./forms";

// Fictional data only: no real prices lists or account numbers.
const product = (over: Partial<Product> = {}): Product => ({
  id: "p1",
  account_id: "a",
  code: "alpha",
  name: "Alpha pack",
  description: null,
  price: 99,
  currency: "MAD",
  kind: "ready_made",
  delivery_mode: "manual",
  is_active: true,
  ...over,
});

const method = (over: Partial<PaymentMethod> = {}): PaymentMethod => ({
  id: "m1",
  account_id: "a",
  product_id: null,
  code: "bank",
  label: "Bank",
  instructions: "SHARED 000",
  position: 0,
  is_active: true,
  ...over,
});

const ctx = (over: Partial<RenderContext> = {}): RenderContext => ({
  catalog: {
    products: [product(), product({ id: "p2", code: "beta", price: 70.5 })],
    paymentMethods: [method()],
  },
  productId: "p1",
  ...over,
});

describe("renderTemplate", () => {
  it("resolves the flow's product, a named product and a payment method", () => {
    expect(
      renderTemplate("{{product.price}} {{ product.currency }} | {{product.beta.price}} | {{payment.bank}}", ctx()),
    ).toBe("99 MAD | 70.50 | SHARED 000");
  });

  it("accepts a price the database returns as a string", () => {
    const c = ctx({ catalog: { products: [product({ price: "70.00" as unknown as number })], paymentMethods: [] } });
    expect(renderTemplate("{{product.price}}", c)).toBe("70");
  });

  it("keeps the quoted price after the product's price changes", () => {
    const quote = { product_id: "p1", price: 80, currency: "MAD" };
    expect(renderTemplate("{{product.price}}", ctx({ quote }))).toBe("80");
    // The quote belongs to one product only.
    expect(renderTemplate("{{product.beta.price}}", ctx({ quote }))).toBe("70.50");
  });

  it.each([
    ["no product linked", "{{product.price}}", { productId: null }],
    ["unknown product", "{{product.gamma.price}}", {}],
    ["unknown field", "{{product.cost}}", {}],
    ["unknown method", "{{payment.other}}", {}],
    ["malformed", "{{payment}}", {}],
    ["no catalog", "{{product.price}}", { catalog: null }],
    ["empty description", "{{product.description}}", {}],
  ])("refuses to render: %s", (_name, template, over) => {
    expect(() => renderTemplate(template, ctx(over))).toThrow(CatalogVariableError);
  });

  it("refuses an inactive product or method", () => {
    const catalog = {
      products: [product({ is_active: false })],
      paymentMethods: [method({ is_active: false })],
    };
    expect(() => renderTemplate("{{product.price}}", ctx({ catalog }))).toThrow(CatalogVariableError);
    expect(() => renderTemplate("{{payment.bank}}", ctx({ catalog }))).toThrow(CatalogVariableError);
  });

  it("prefers a product's own method, and never falls back past a disabled one", () => {
    const own = method({ id: "m2", product_id: "p1", instructions: "OWN 111" });
    const catalog = { products: [product()], paymentMethods: [method(), own] };
    expect(renderTemplate("{{payment.bank}}", ctx({ catalog }))).toBe("OWN 111");
    expect(renderTemplate("{{payment.bank}}", ctx({ catalog, productId: "p2" }))).toBe("SHARED 000");
    const off = { ...catalog, paymentMethods: [method(), { ...own, is_active: false }] };
    expect(() => renderTemplate("{{payment.bank}}", ctx({ catalog: off }))).toThrow(CatalogVariableError);
  });

  it("never expands text a customer typed", () => {
    const vars = { name: "{{payment.bank}}" };
    expect(renderTemplate("Hi {{vars.name}}", ctx({ vars }))).toBe("Hi {{payment.bank}}");
    expect(renderTemplate("{{message.text}}", ctx({ messageText: "{{payment.bank}}" }))).toBe("{{payment.bank}}");
  });

  it("keeps the earlier behaviour for other placeholders", () => {
    expect(renderTemplate("a {{vars.missing}} b {{other}}", ctx())).toBe("a  b {{other}}");
    expect(renderTemplate("a {{other}}", ctx({ unknown: "empty" }))).toBe("a ");
    expect(renderTemplate("{{vars.x}} {{product.price}}", ctx({ catalogOnly: true }))).toBe("{{vars.x}} 99");
  });
});

describe("payload helpers", () => {
  it("renders visible strings and leaves routing keys alone", () => {
    const payload = { text: "{{product.price}}", buttons: [{ reply_id: "{{product.price}}", title: "{{product.name}}" }] };
    expect(renderDeep(payload, ctx(), UNRENDERED_KEYS)).toEqual({
      text: "99",
      buttons: [{ reply_id: "{{product.price}}", title: "Alpha pack" }],
    });
    expect(hasCatalogRefs(payload)).toBe(true);
    expect(hasCatalogRefs({ text: "{{vars.x}}" })).toBe(false);
    expect(maskCatalogRefs("{{payment.bank}} {{vars.x}}")).toBe("0 {{vars.x}}");
  });

  it("parses prices and suggests codes", () => {
    expect([parsePrice("99"), parsePrice(" 99,50 "), parsePrice("-1"), parsePrice("1e3"), parsePrice("")]).toEqual([99, 99.5, null, null, null]);
    expect(suggestCode("EPS Primaire 70!")).toBe("eps_primaire_70");
  });
});
