using AgentPilot.Api.Contracts;
using AgentPilot.Api.Data;
using AgentPilot.Api.Infrastructure;
using AgentPilot.Api.Models;
using Microsoft.EntityFrameworkCore;

namespace AgentPilot.Api.Services;

/// <summary>AP-219：Release 发布日志的登记、搜索、排序与分页查询。</summary>
public sealed class ReleaseLogService(AppDbContext db)
{
    public async Task<ReleaseLogPageDto> QueryAsync(
        string? search,
        string? sortBy,
        string? sortDir,
        int page,
        int pageSize,
        CancellationToken cancellationToken)
    {
        var query = db.ReleaseLogs.AsNoTracking().AsQueryable();
        if (!string.IsNullOrWhiteSpace(search))
        {
            var term = search.Trim();
            query = query.Where(item => item.ProjectName.Contains(term) ||
                                        (item.ReleaseId != null && item.ReleaseId.Contains(term)));
        }

        var ascending = string.Equals(sortDir, "asc", StringComparison.OrdinalIgnoreCase);
        query = (sortBy ?? string.Empty).Trim().ToLowerInvariant() switch
        {
            "project" => ascending ? query.OrderBy(item => item.ProjectName) : query.OrderByDescending(item => item.ProjectName),
            "packagesize" => ascending ? query.OrderBy(item => item.PackageSizeBytes) : query.OrderByDescending(item => item.PackageSizeBytes),
            "finishedat" => ascending ? query.OrderBy(item => item.FinishedAtUtc) : query.OrderByDescending(item => item.FinishedAtUtc),
            // AP-219 返工：耗时 = 结束时间 - 开始时间，支持按耗时升/降序排序。
            "duration" => ascending
                ? query.OrderBy(item => EF.Functions.DateDiffMillisecond(item.StartedAtUtc, item.FinishedAtUtc))
                : query.OrderByDescending(item => EF.Functions.DateDiffMillisecond(item.StartedAtUtc, item.FinishedAtUtc)),
            // AP-254：网站不可用时间（发布重启到健康检查通过的实测停机时长），支持升/降序排序。
            "unavailable" => ascending
                ? query.OrderBy(item => item.UnavailableMs)
                : query.OrderByDescending(item => item.UnavailableMs),
            "releaseid" => ascending ? query.OrderBy(item => item.ReleaseId) : query.OrderByDescending(item => item.ReleaseId),
            _ => ascending ? query.OrderBy(item => item.StartedAtUtc) : query.OrderByDescending(item => item.StartedAtUtc)
        };

        var current = Math.Max(1, page);
        var size = Math.Clamp(pageSize, 1, 100);
        var total = await query.CountAsync(cancellationToken);
        var items = await query
            .Skip((current - 1) * size)
            .Take(size)
            .Select(item => new ReleaseLogDto(
                item.Id,
                item.ProjectName,
                item.ReleaseId,
                item.PackageSizeBytes,
                item.StartedAtUtc,
                item.FinishedAtUtc,
                item.CreatedAtUtc,
                item.UnavailableMs))
            .ToListAsync(cancellationToken);
        var totalPages = Math.Max(1, (int)Math.Ceiling(total / (double)size));
        return new ReleaseLogPageDto(items, total, current, size, totalPages);
    }

    public async Task<ReleaseLogDto> AddAsync(
        CreateReleaseLogRequest request,
        int userId,
        CancellationToken cancellationToken)
    {
        var projectName = (request.ProjectName ?? string.Empty).Trim();
        if (projectName.Length == 0)
            throw new DomainException("项目名称不能为空。", StatusCodes.Status400BadRequest);
        if (request.PackageSizeBytes < 0)
            throw new DomainException("包大小不能为负数。", StatusCodes.Status400BadRequest);
        if (request.FinishedAtUtc < request.StartedAtUtc)
            throw new DomainException("结束时间不能早于开始时间。", StatusCodes.Status400BadRequest);
        var startedAtUtc = request.StartedAtUtc.ToUniversalTime();
        var finishedAtUtc = request.FinishedAtUtc.ToUniversalTime();
        if (request.UnavailableMs is < 0)
            throw new DomainException("网站不可用时间不能为负数。", StatusCodes.Status400BadRequest);
        if (request.UnavailableMs is { } unavailableMs &&
            unavailableMs > (long)(finishedAtUtc - startedAtUtc).TotalMilliseconds)
            throw new DomainException("网站不可用时间不能超过发布耗时。", StatusCodes.Status400BadRequest);

        var entity = new ReleaseLog
        {
            ProjectName = projectName,
            ReleaseId = string.IsNullOrWhiteSpace(request.ReleaseId) ? null : request.ReleaseId.Trim(),
            PackageSizeBytes = request.PackageSizeBytes,
            StartedAtUtc = startedAtUtc,
            FinishedAtUtc = finishedAtUtc,
            UnavailableMs = request.UnavailableMs,
            ReportedByUserId = userId,
            CreatedAtUtc = DateTime.UtcNow
        };
        db.ReleaseLogs.Add(entity);
        await db.SaveChangesAsync(cancellationToken);
        return new ReleaseLogDto(
            entity.Id, entity.ProjectName, entity.ReleaseId, entity.PackageSizeBytes,
            entity.StartedAtUtc, entity.FinishedAtUtc, entity.CreatedAtUtc, entity.UnavailableMs);
    }
}
