import { TabFilters } from "@/components/TabBar";
import { useTranslation } from "../../i18n";

export const CATALOG_SOURCES = ["all", "composio", "arcade", "installed"] as const;
export type CatalogSource = typeof CATALOG_SOURCES[number];
export const CATALOG_SOURCE_NAMES = { composio: "Composio", arcade: "Arcade", executor: "Executor", installed: "Installed", all: "All" };

export function CatalogSourceFilters({ source, onChange }: { source: CatalogSource; onChange: (source: CatalogSource) => void }) {
  const { t } = useTranslation();
  return <TabFilters label={t("catalogSourceFilters.ariaLabel", { defaultValue: "App filters" })} size="standard" items={CATALOG_SOURCES.map(value => ({ value, label: CATALOG_SOURCE_NAMES[value] }))} value={source} onValueChange={onChange} />;
}
