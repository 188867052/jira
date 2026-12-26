import { FormEvent, useEffect, useState } from "react";
import { apiRequest } from "../api";
import { formatDateTime } from "../lib/format";

type ReleaseLogItem = {
  id: number;
  projectName: string;
  releaseId: string | null;
  packageSizeBytes: number;
  startedAtUtc: string;
  finishedAtUtc: string;
  createdAtUtc: string;
  /** AP-254：网站不可用时间（毫秒）；AP-254 之前的历史发布没有实测数据，为 null。 */
  unavailableMs?: number | null;
};

type ReleaseLogPage = {
  items: ReleaseLogItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

/** AP-219：Release 日志表格列，均可点击表头排序（AP-254 新增「网站不可用时间」列）。 */
const COLUMNS: { key: string; label: string }[] = [
  { key: "project", label: "项目名称" },
  { key: "packageSize", label: "包大小" },
  { key: "duration", label: "耗时" },
  { key: "unavailable", label: "网站不可用时间" },
  { key: "startedAt", label: "开始时间" },
  { key: "finishedAt", label: "结束时间" }
];

function defaultSortDir(key: string): "asc" | "desc" {
  return key === "startedAt" || key === "finishedAt" || key === "packageSize" || key === "duration" || key === "unavailable" ? "desc" : "asc";
}

/** AP-254：毫秒时长格式化为易读文本（如「3 秒」「1 分 5 秒」「850 毫秒」），耗时列与网站不可用时间列共用。 */
export function formatDurationMs(totalMs: number): string {
  if (!Number.isFinite(totalMs) || totalMs < 0) return "—";
  if (totalMs < 1000) return `${totalMs} 毫秒`;
  const totalSeconds = Math.round(totalMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  return `${seconds} 秒`;
}

/** AP-219 返工：按开始/结束时间计算发布耗时并格式化为易读文本（如「3 分 16 秒」）。 */
export function formatReleaseDuration(startedAtUtc: string, finishedAtUtc: string): string {
  const started = Date.parse(startedAtUtc);
  const finished = Date.parse(finishedAtUtc);
  if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) return "—";
  return formatDurationMs(finished - started);
}

/** AP-254：网站不可用时间格式化；历史发布未记录（null）时显示破折号。 */
export function formatUnavailableDuration(unavailableMs: number | null | undefined): string {
  if (unavailableMs === null || unavailableMs === undefined) return "—";
  return formatDurationMs(unavailableMs);
}

/** AP-219：字节数格式化为易读的包大小（B / KB / MB / GB）。 */
export function formatPackageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIndex]}`;
}

/** AP-219：全局设置页「Release 日志」：展示发布包大小、开始/结束时间与项目名称，支持搜索、排序与分页。 */
export default function ReleaseLogSettings() {
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [sortBy, setSortBy] = useState("startedAt");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [reloadTick, setReloadTick] = useState(0);
  const [data, setData] = useState<ReleaseLogPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({
      search: appliedSearch,
      sortBy,
      sortDir,
      page: String(page),
      pageSize: String(pageSize)
    });
    setLoading(true);
    setError("");
    apiRequest<ReleaseLogPage>(`/release-logs?${query}`, { signal: controller.signal })
      .then((result) => setData(result))
      .catch((requestError: Error) => {
        if (requestError.name !== "AbortError") setError(requestError.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [appliedSearch, page, pageSize, sortBy, sortDir, reloadTick]);

  const toggleSort = (key: string) => {
    if (sortBy === key) {
      setSortDir((current) => (current === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(key);
      setSortDir(defaultSortDir(key));
    }
    setPage(1);
  };

  const sortIndicator = (key: string): string =>
    sortBy !== key ? "↕" : sortDir === "asc" ? "↑" : "↓";

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    setAppliedSearch(search.trim());
    setPage(1);
  };

  const items = data?.items ?? [];

  return (
    <section className="panel nav-settings-panel api-performance release-logs" id="settings-release-logs" aria-label="Release 日志列表">
      <div className="api-performance-heading">
        <div>
          <h2>Release 日志</h2>
          <p className="muted">记录各项目发布包的包大小、发布耗时与网站不可用时间（发布重启到健康检查通过的实测停机时长），可按项目名称或 Release 编号搜索，并点击表头排序。</p>
        </div>
        <div className="api-log-actions">
          <button type="button" className="button ghost small" disabled={loading} onClick={() => setReloadTick((tick) => tick + 1)}>刷新日志</button>
        </div>
      </div>

      <div className="api-performance-toolbar">
        <form className="api-performance-search" onSubmit={submitSearch}>
          <input
            type="search"
            value={search}
            aria-label="搜索 Release 日志"
            placeholder="搜索项目名称或 Release 编号"
            onChange={(event) => setSearch(event.target.value)}
          />
          <button type="submit" className="button ghost small" disabled={loading}>搜索</button>
        </form>
      </div>

      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {loading ? <p className="muted api-performance-loading">正在加载 Release 日志…</p> : null}
      {!loading && !error && items.length === 0 ? <p className="empty-state api-performance-empty">当前条件下暂无 Release 日志。</p> : null}

      {items.length > 0 ? (
        <div className="api-performance-table-section">
          <div className="api-performance-table-heading">
            <h3>发布记录</h3>
            <span className="muted">共 {data?.total ?? 0} 条记录</span>
          </div>
          <div className="table-wrap">
            <table className="all-issues-table api-performance-table" aria-label="Release 日志列表">
              <thead>
                <tr>
                  {COLUMNS.map((column) => (
                    <th key={column.key} aria-sort={sortBy === column.key ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                      <button
                        type="button"
                        className={`th-sort${sortBy === column.key ? " active" : ""}`}
                        aria-label={`按${column.label}排序`}
                        onClick={() => toggleSort(column.key)}
                      >
                        {column.label}
                        <span aria-hidden="true">{sortIndicator(column.key)}</span>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} className="release-log-row">
                    <td>
                      {item.projectName}
                      {item.releaseId ? <code className="release-log-id" title={item.releaseId}>{item.releaseId}</code> : null}
                    </td>
                    <td title={`${item.packageSizeBytes} 字节`}>{formatPackageSize(item.packageSizeBytes)}</td>
                    <td title={`${item.startedAtUtc} → ${item.finishedAtUtc}`} className="release-log-duration">{formatReleaseDuration(item.startedAtUtc, item.finishedAtUtc)}</td>
                    <td
                      title={item.unavailableMs === null || item.unavailableMs === undefined
                        ? "未记录（AP-254 之前的历史发布没有实测停机时长）"
                        : `发布重启服务至健康检查通过期间网站不可用，共 ${item.unavailableMs} 毫秒`}
                      className="release-log-unavailable"
                    >
                      {formatUnavailableDuration(item.unavailableMs)}
                    </td>
                    <td title={item.startedAtUtc}>{formatDateTime(item.startedAtUtc)}</td>
                    <td title={item.finishedAtUtc}>{formatDateTime(item.finishedAtUtc)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="api-performance-pagination">
            <span>第 {data?.page ?? page} / {data?.totalPages ?? 1} 页</span>
            <label>每页
              <select aria-label="每页 Release 日志数" value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }}>
                <option value={20}>20</option><option value={50}>50</option><option value={100}>100</option>
              </select>
            </label>
            <button type="button" className="button ghost small" disabled={loading || (data?.page ?? page) <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>上一页</button>
            <button type="button" className="button ghost small" disabled={loading || (data?.page ?? page) >= (data?.totalPages ?? 1)} onClick={() => setPage((current) => current + 1)}>下一页</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
