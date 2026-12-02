// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanyAccess } from "./CompanyAccess";

const listMembersMock = vi.hoisted(() => vi.fn());
const listJoinRequestsMock = vi.hoisted(() => vi.fn());
const updateMemberMock = vi.hoisted(() => vi.fn());
const archiveMemberMock = vi.hoisted(() => vi.fn());
const listAgentsMock = vi.hoisted(() => vi.fn());
const listIssuesMock = vi.hoisted(() => vi.fn());
const listInvitesMock = vi.hoisted(() => vi.fn());
const listCloudStacksMock = vi.hoisted(() => vi.fn());
const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockSearchParamsState = vi.hoisted(() => ({ current: new URLSearchParams() }));

const voiceMocks = vi.hoisted(() => {
  type Chunk = { base64: string; byteLength: number; level: number };
  type StreamOptions = { sampleRate?: number; onChunk: (chunk: Chunk) => void };

  const microphone = () => ({
    stop: vi.fn(async () => {}),
    setMuted: vi.fn(),
    isMuted: () => false,
    getLevel: () => 0,
    settings: {},
  });

  return {
    microphone,
    enrollVoiceSpeaker: vi.fn(
      async (_companyId: string, _chunks: string[]): Promise<{ ok: boolean; dim?: number }> => ({
        ok: true,
        dim: 192,
      }),
    ),
    createMicrophoneStream: vi.fn(async (_options: StreamOptions) => microphone()),
  };
});

vi.mock("@/api/voiceSessions", () => ({
  enrollVoiceSpeaker: voiceMocks.enrollVoiceSpeaker,
}));

vi.mock("@/lib/pcm-audio", () => ({
  DEFAULT_MIC_SAMPLE_RATE: 16_000,
  createMicrophoneStream: voiceMocks.createMicrophoneStream,
}));

vi.mock("@/api/cloud", () => ({
  cloudApi: { listStacks: listCloudStacksMock },
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    listMembers: (companyId: string) => listMembersMock(companyId),
    listJoinRequests: (companyId: string, status: string) => listJoinRequestsMock(companyId, status),
    updateMember: (companyId: string, memberId: string, input: unknown) =>
      updateMemberMock(companyId, memberId, input),
    updateMemberPermissions: vi.fn(),
    updateMemberAccess: vi.fn(),
    archiveMember: (companyId: string, memberId: string, input: unknown) =>
      archiveMemberMock(companyId, memberId, input),
    approveJoinRequest: vi.fn(),
    rejectJoinRequest: vi.fn(),
    listInvites: (companyId: string, options: unknown) => listInvitesMock(companyId, options),
    createCompanyInvite: vi.fn(),
    revokeInvite: vi.fn(),
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (companyId: string) => listAgentsMock(companyId),
  },
}));

vi.mock("@/api/issues", () => ({
  issuesApi: {
    list: (companyId: string, filters: unknown) => listIssuesMock(companyId, filters),
  },
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  Navigate: ({ to }: { to: string }) => <div data-testid="navigate">{to}</div>,
  useSearchParams: () => [mockSearchParamsState.current, vi.fn()],
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: mockUsePluginSlots,
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Paperclip" },
  }),
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(text),
  );
}

async function renderPage(container: HTMLDivElement) {
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <CompanyAccess />
      </QueryClientProvider>,
    );
  });
  await flushReact();
  await flushReact();
  return root;
}

async function openEditDialog(container: HTMLDivElement) {
  const editButton = findButton(container, "Edit");
  expect(editButton).toBeTruthy();
  await act(async () => {
    editButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flushReact();
}

function streamOptions() {
  return voiceMocks.createMicrophoneStream.mock.calls[0][0] as {
    onChunk: (chunk: { base64: string; byteLength: number; level: number }) => void;
  };
}

function recordButton(): HTMLButtonElement {
  const button = document.body.querySelector<HTMLButtonElement>(
    '[data-testid="voice-enroll-button"]',
  );
  if (!button) throw new Error("voice enrollment button not found");
  return button;
}

describe("CompanyAccess voice enrollment", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mockSearchParamsState.current = new URLSearchParams();
    listInvitesMock.mockResolvedValue({ invites: [], nextOffset: null });
    listCloudStacksMock.mockResolvedValue({ stacks: [] });
    listMembersMock.mockResolvedValue({
      members: [
        {
          id: "member-1",
          companyId: "company-1",
          principalType: "user",
          principalId: "user-1",
          status: "active",
          membershipRole: "owner",
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:00:00.000Z",
          user: {
            id: "user-1",
            email: "codexcoder@paperclip.local",
            name: "Codex Coder",
            image: null,
          },
          grants: [],
        },
      ],
      access: {
        currentUserRole: "owner",
        canManageMembers: true,
        canInviteUsers: true,
        canApproveJoinRequests: false,
      },
    });
    listJoinRequestsMock.mockResolvedValue([]);
    updateMemberMock.mockResolvedValue({});
    archiveMemberMock.mockResolvedValue({ reassignedIssueCount: 0 });
    listAgentsMock.mockResolvedValue([]);
    listIssuesMock.mockResolvedValue([]);
    mockUsePluginSlots.mockReturnValue({ slots: [], isLoading: false, errorMessage: null });
    voiceMocks.createMicrophoneStream.mockClear();
    voiceMocks.enrollVoiceSpeaker.mockReset();
    voiceMocks.enrollVoiceSpeaker.mockResolvedValue({ ok: true, dim: 192 });
  });

  afterEach(() => {
    vi.useRealTimers();
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  it("shows the voice enrollment control in the member edit dialog", async () => {
    const root = await renderPage(container);
    await openEditDialog(container);

    expect(document.body.textContent).toContain("声音（声纹）");
    expect(document.body.textContent).toContain("录制 5 秒");
    expect(findButton(document.body, "录入声音")).toBeTruthy();

    await act(async () => root.unmount());
  });

  it("records five seconds and saves the voiceprint", async () => {
    const root = await renderPage(container);
    await openEditDialog(container);

    vi.useFakeTimers();
    act(() => {
      recordButton().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushMicrotasks();

    expect(voiceMocks.createMicrophoneStream).toHaveBeenCalledTimes(1);
    expect(recordButton().textContent).toContain("录制中");

    const frames = Array.from({ length: 250 }, (_, index) => `frame-${index}`);
    act(() => {
      for (const base64 of frames) {
        streamOptions().onChunk({ base64, byteLength: 640, level: 0.4 });
      }
    });

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await flushMicrotasks();
    vi.useRealTimers();

    expect(voiceMocks.enrollVoiceSpeaker).toHaveBeenCalledTimes(1);
    const [companyId, chunks] = voiceMocks.enrollVoiceSpeaker.mock.calls[0];
    expect(companyId).toBe("company-1");
    expect(chunks).toHaveLength(250);
    expect(chunks[0]).toBe("frame-0");
    expect(chunks.at(-1)).toBe("frame-249");

    const microphone = await voiceMocks.createMicrophoneStream.mock.results[0].value;
    expect(microphone.stop).toHaveBeenCalledTimes(1);
    expect(findButton(document.body, "已保存")).toBeTruthy();

    await act(async () => root.unmount());
  });

  it("surfaces an enrollment upload failure with a retry action", async () => {
    voiceMocks.enrollVoiceSpeaker.mockRejectedValueOnce(new Error("声纹服务不可用"));
    const root = await renderPage(container);
    await openEditDialog(container);

    vi.useFakeTimers();
    act(() => {
      recordButton().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flushMicrotasks();

    act(() => {
      streamOptions().onChunk({ base64: "frame-1", byteLength: 640, level: 0.4 });
    });

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    await flushMicrotasks();
    vi.useRealTimers();

    expect(document.body.textContent).toContain("声纹服务不可用");
    expect(findButton(document.body, "重试录入")).toBeTruthy();

    await act(async () => root.unmount());
  });
});
