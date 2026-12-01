import { describe, expect, it } from "vitest";
import { t } from ".";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";
import { loadAllLocaleMessages } from "./locales";
import { validateLocaleMessages } from "./locale-validation";

// The full sweep parses and walks all 40 locale files (~20k strings each, and
// 38 of them are verbatim English copies). That walk costs ~7s locally and the
// only result it can produce beyond the zh-CN check below is a key or safety
// drift in an untranslated locale, which CI covers. Run it locally with
// PAPERCLIP_FULL_LOCALE_CHECK=1.
const fullLocaleSweep =
  process.env.CI === "true" || process.env.CI === "1" || process.env.PAPERCLIP_FULL_LOCALE_CHECK === "1";

describe("locale validation", () => {
  it("resolves English messages with key and default fallbacks", () => {
    expect(t("app.noCompanies.title")).toBe(en.app.noCompanies.title);
    expect(t("app.missing", { defaultValue: "Fallback" })).toBe("Fallback");
    expect(t("app.missing")).toBe("app.missing");
  });

  it.skipIf(!fullLocaleSweep)("accepts registered locale files", async () => {
    const localeMessages = await loadAllLocaleMessages();
    expect(Object.keys(localeMessages)).toContain("en");
    for (const [locale, messages] of Object.entries(localeMessages)) {
      expect(validateLocaleMessages(messages), locale).toEqual([]);
    }
  }, 120_000);

  // Always on: zh-CN is the only locale we actually translate, so it is the one
  // whose wording can drift from English. Costs ~0.2s.
  it("accepts the maintained zh-CN locale", () => {
    expect(validateLocaleMessages(zhCN)).toEqual([]);
  });

  it("rejects missing and extra nested keys", () => {
    expect(
      validateLocaleMessages({
        app: {
          noCompanies: {
            title: en.app.noCompanies.title,
            description: en.app.noCompanies.description,
            unexpected: "Unexpected",
          },
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        "app.noCompanies.newCompany is missing",
        "app.noCompanies.unexpected is not defined in English",
      ]),
    );
  });

  it("rejects non-string leaves", () => {
    expect(
      validateLocaleMessages({
        app: {
          noCompanies: {
            ...en.app.noCompanies,
            title: ["Create your first company"],
          },
        },
      }),
    ).toEqual(
      expect.arrayContaining(["app.noCompanies.title must be a string"]),
    );
  });

  it("requires interpolation placeholders to match English", () => {
    const reference = {
      message: "Invite {{name}} to {{company}}",
    };

    expect(
      validateLocaleMessages({ message: "Invite {{name}}" }, reference),
    ).toEqual([
      'message interpolation placeholders must match English exactly: expected ["company","name"], received ["name"]',
    ]);
  });

  it("rejects executable, raw HTML, and unexpected link payloads not present in English", () => {
    const reference = {
      script: "Create company",
      handler: "Create company",
      js: "Create company",
      data: "Create company",
      url: "Create company",
      html: "Create company",
    };

    expect(
      validateLocaleMessages(
        {
          script: "<script>alert(1)</script>",
          handler: '<span ONCLICK="alert(1)">Create</span>',
          js: "javascript:alert(1)",
          data: "data:text/html,hello",
          url: "https://example.test",
          html: "<strong>Create company</strong>",
        },
        reference,
      ),
    ).toEqual(
      expect.arrayContaining([
        "script contains disallowed <script",
        "handler contains disallowed event-handler attribute",
        "js contains disallowed javascript:",
        "data contains disallowed data:",
        "url contains disallowed unexpected URL",
        "html contains disallowed raw HTML tag",
      ]),
    );
  });

  it("caps localized string length relative to English", () => {
    expect(
      validateLocaleMessages(
        { message: "x".repeat(200) },
        { message: "Short" },
      ),
    ).toEqual(["message is too long: 200 characters exceeds 133"]);
  });
});
