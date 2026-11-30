import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { chatEndpointsApi } from "@/api/chatEndpoints";
import { queryKeys } from "@/lib/queryKeys";
import {
  Activity,
  GitPullRequest,
  MessageSquare,
  Settings,
  Users,
} from "lucide-react";
import { MobileContextualNav, type MobileContextualNavItem } from "../MobileContextualNav";
import { SidebarNavItem } from "../SidebarNavItem";
import { contextualSidebarStyles } from "../contextual-sidebar-styles";
import { useTranslation } from "../../i18n";

function useChatDetailNavItems(endpointId: string): MobileContextualNavItem[] {
  const { t } = useTranslation();
  const endpoint = useQuery({
    queryKey: queryKeys.chatEndpoints.detail(endpointId),
    queryFn: () => chatEndpointsApi.get(endpointId),
    enabled: Boolean(endpointId),
  });
  const isGitHub = endpoint.data?.provider === "github";

  return useMemo<MobileContextualNavItem[]>(
    () => [
      { key: "settings", to: `/apps/chat/${endpointId}/settings`, label: t("chatDetailSidebar.settings", { defaultValue: "Settings" }), icon: Settings, end: true },
      { key: "access", to: `/apps/chat/${endpointId}/access`, label: t("chatDetailSidebar.access", { defaultValue: "Access" }), icon: Users, end: true },
      ...(isGitHub
        ? [{ key: "reviews", to: `/apps/chat/${endpointId}/reviews`, label: t("chatDetailSidebar.reviews", { defaultValue: "Reviews" }), icon: GitPullRequest }]
        : []),
      { key: "conversations", to: `/apps/chat/${endpointId}/conversations`, label: t("chatDetailSidebar.conversations", { defaultValue: "Conversations" }), icon: MessageSquare, end: true },
      { key: "activity", to: `/apps/chat/${endpointId}/activity`, label: t("chatDetailSidebar.activity", { defaultValue: "Activity" }), icon: Activity, end: true },
    ],
    [endpointId, isGitHub, t],
  );
}

export function ChatDetailSidebar({
  endpointId,
  NavItem = SidebarNavItem,
}: {
  endpointId: string;
  NavItem?: typeof SidebarNavItem;
}) {
  const { t } = useTranslation();
  const items = useChatDetailNavItems(endpointId);

  return (
    <aside className="flex h-full min-h-0 w-full flex-col border-r border-border bg-background">
      <nav
        aria-label={t("chatDetailSidebar.navAria", { defaultValue: "Chat connection" })}
        data-slot="contextual-sidebar-nav"
        className={contextualSidebarStyles.nav}
      >
        <div
          data-slot="contextual-sidebar-group"
          className={contextualSidebarStyles.group}
        >
          {items.map((item) => (
            <NavItem
              key={item.key}
              to={item.to}
              label={item.label}
              icon={item.icon ?? Settings}
              end={item.end}
            />
          ))}
        </div>
      </nav>
    </aside>
  );
}

export function ChatDetailMobileNav({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const items = useChatDetailNavItems(endpointId);

  return (
    <MobileContextualNav
      surface="chat-detail"
      ariaLabel={t("chatDetailSidebar.navAria", { defaultValue: "Chat connection" })}
      groups={[{ key: "chat-detail", items }]}
    />
  );
}
