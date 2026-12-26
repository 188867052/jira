import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReleaseLogSettings, { formatPackageSize, formatReleaseDuration, formatUnavailableDuration } from "./release-log-settings";

const payload = {
  items: [
    {
      id: 2,
      projectName: "Agent Pilot",
      releaseId: "20261226T025944Z",
      packageSizeBytes: 56436129,
      startedAtUtc: "2026-12-26T02:59:44Z",
      finishedAtUtc: "2026-12-26T03:03:00Z",
      createdAtUtc: "2026-12-26T03:05:00Z",
      unavailableMs: 3200
    },
    {
      id: 1,
      projectName: "Quant Hub",
      releaseId: "20261226T010000Z",
      packageSizeBytes: 12345678,
      startedAtUtc: "2026-12-26T01:00:00Z",
      finishedAtUtc: "2026-12-26T01:02:00Z",
      createdAtUtc: "2026-12-26T01:03:00Z",
      unavailableMs: null
    }
  ],
  total: 2,
  page: 1,
  pageSize: 20,
  totalPages: 1
};

describe("ReleaseLogSettings", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })));
  });

  afterEach(() => vi.unstubAllGlobals());

  it("AP-219: 展示 Release 日志表格（项目名称、包大小、开始时间、结束时间）与发布编号", async () => {
    render(<ReleaseLogSettings />);
    const section = await screen.findByRole("region", { name: "Release 日志列表" });
    expect(within(section).getByText("Agent Pilot")).toBeInTheDocument();
    expect(within(section).getByText("53.8 MB")).toBeInTheDocument();
    expect(within(section).getByText("11.8 MB")).toBeInTheDocument();
    expect(within(section).getByText("20261226T025944Z")).toBeInTheDocument();
    expect(within(section).getByText("共 2 条记录")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/release-logs?"), expect.anything());
    expect(formatPackageSize(1024)).toBe("1.0 KB");
  });

  it("AP-219: 点击表头可切换升/降序并带 sortBy/sortDir 重新查询", async () => {
    render(<ReleaseLogSettings />);
    await screen.findByText("53.8 MB");
    expect(screen.getByRole("columnheader", { name: /开始时间/ }).getAttribute("aria-sort")).toBe("descending");

    fireEvent.click(screen.getByRole("button", { name: "按包大小排序" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    let url = String(vi.mocked(fetch).mock.calls[1][0]);
    expect(url).toContain("sortBy=packageSize");
    expect(url).toContain("sortDir=desc");

    fireEvent.click(screen.getByRole("button", { name: "按包大小排序" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    url = String(vi.mocked(fetch).mock.calls[2][0]);
    expect(url).toContain("sortDir=asc");

    fireEvent.click(screen.getByRole("button", { name: "按项目名称排序" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    url = String(vi.mocked(fetch).mock.calls[3][0]);
    expect(url).toContain("sortBy=project");
    expect(url).toContain("sortDir=asc");
  });

  it("AP-219: 搜索项目名称或 Release 编号后带 search 重新查询", async () => {
    render(<ReleaseLogSettings />);
    await screen.findByText("53.8 MB");

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索 Release 日志" }), { target: { value: "Quant" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain("search=Quant");
  });

  it("AP-219 返工: 表格新增耗时列并支持按耗时排序", async () => {
    render(<ReleaseLogSettings />);
    const section = await screen.findByRole("region", { name: "Release 日志列表" });
    expect(within(section).getByRole("columnheader", { name: /耗时/ })).toBeInTheDocument();
    expect(within(section).getByText("3 分 16 秒")).toBeInTheDocument();
    expect(within(section).getByText("2 分")).toBeInTheDocument();
    expect(formatReleaseDuration("2026-12-26T02:59:44Z", "2026-12-26T03:03:00Z")).toBe("3 分 16 秒");
    expect(formatReleaseDuration("2026-12-26T03:00:00Z", "2026-12-26T03:00:00Z")).toBe("0 毫秒");
    expect(formatReleaseDuration("bad", "2026-12-26T03:00:00Z")).toBe("—");

    fireEvent.click(screen.getByRole("button", { name: "按耗时排序" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const url = String(vi.mocked(fetch).mock.calls[1][0]);
    expect(url).toContain("sortBy=duration");
    expect(url).toContain("sortDir=desc");
  });

  it("AP-254: 网站不可用时间列展示实测停机时长（历史记录显示 —）并支持排序", async () => {
    render(<ReleaseLogSettings />);
    const section = await screen.findByRole("region", { name: "Release 日志列表" });
    expect(within(section).getByRole("columnheader", { name: /网站不可用时间/ })).toBeInTheDocument();
    expect(within(section).getByText("3 秒")).toBeInTheDocument();
    expect(within(section).getAllByText("—").length).toBeGreaterThan(0);

    expect(formatUnavailableDuration(3200)).toBe("3 秒");
    expect(formatUnavailableDuration(850)).toBe("850 毫秒");
    expect(formatUnavailableDuration(65000)).toBe("1 分 5 秒");
    expect(formatUnavailableDuration(null)).toBe("—");
    expect(formatUnavailableDuration(undefined)).toBe("—");
    expect(formatUnavailableDuration(-1)).toBe("—");

    fireEvent.click(screen.getByRole("button", { name: "按网站不可用时间排序" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const url = String(vi.mocked(fetch).mock.calls[1][0]);
    expect(url).toContain("sortBy=unavailable");
    expect(url).toContain("sortDir=desc");
  });
});
