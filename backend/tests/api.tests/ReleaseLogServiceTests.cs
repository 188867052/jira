using AgentPilot.Api.Contracts;
using AgentPilot.Api.Infrastructure;
using AgentPilot.Api.Services;

namespace AgentPilot.Api.Tests;

/// <summary>AP-219：Release 日志登记与搜索/排序/分页查询。</summary>
public sealed class ReleaseLogServiceTests
{
    [Fact]
    public async Task AddAndQuery_SearchableSortablePaged()
    {
        await using var database = await TestDatabase.CreateAsync();
        await using var context = database.CreateContext();
        var adminId = await TestSeed.UserIdAsync(context, TestSeed.AdminEmail);
        var service = new ReleaseLogService(context);

        var first = await service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", "20261226T025944Z", 56_436_129,
            new DateTime(2026, 12, 26, 2, 59, 44, DateTimeKind.Utc),
            new DateTime(2026, 12, 26, 3, 3, 0, DateTimeKind.Utc)), adminId, CancellationToken.None);
        await service.AddAsync(new CreateReleaseLogRequest(
            "Quant Hub", "20261226T010000Z", 12_345_678,
            new DateTime(2026, 12, 26, 1, 0, 0, DateTimeKind.Utc),
            new DateTime(2026, 12, 26, 1, 2, 0, DateTimeKind.Utc)), adminId, CancellationToken.None);
        await service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", "20261225T120000Z", 99_000_000,
            new DateTime(2026, 12, 25, 12, 0, 0, DateTimeKind.Utc),
            new DateTime(2026, 12, 25, 12, 5, 0, DateTimeKind.Utc)), adminId, CancellationToken.None);

        Assert.True(first.Id > 0);
        Assert.Equal(56_436_129, first.PackageSizeBytes);

        var all = await service.QueryAsync(null, null, null, 1, 20, CancellationToken.None);
        Assert.Equal(3, all.Total);
        Assert.Equal("20261226T025944Z", all.Items[0].ReleaseId);

        var filtered = await service.QueryAsync("Quant", null, null, 1, 20, CancellationToken.None);
        Assert.Equal(1, filtered.Total);
        Assert.Equal("Quant Hub", filtered.Items[0].ProjectName);

        var bySize = await service.QueryAsync(null, "packageSize", "asc", 1, 20, CancellationToken.None);
        Assert.Equal("Quant Hub", bySize.Items[0].ProjectName);

        var paged = await service.QueryAsync(null, "startedAt", "desc", 2, 2, CancellationToken.None);
        Assert.Equal(3, paged.Total);
        Assert.Equal(2, paged.TotalPages);
        Assert.Single(paged.Items);
        Assert.Equal("20261225T120000Z", paged.Items[0].ReleaseId);

        // AP-219 返工：按耗时排序（第二条 2 分钟最短，第三条 5 分钟最长）。
        var byDurationAsc = await service.QueryAsync(null, "duration", "asc", 1, 20, CancellationToken.None);
        Assert.Equal("20261226T010000Z", byDurationAsc.Items[0].ReleaseId);
        var byDurationDesc = await service.QueryAsync(null, "duration", "desc", 1, 20, CancellationToken.None);
        Assert.Equal("20261225T120000Z", byDurationDesc.Items[0].ReleaseId);
    }

    [Fact]
    public async Task Add_InvalidRange_ThrowsDomainException()
    {
        await using var database = await TestDatabase.CreateAsync();
        await using var context = database.CreateContext();
        var adminId = await TestSeed.UserIdAsync(context, TestSeed.AdminEmail);
        var service = new ReleaseLogService(context);

        await Assert.ThrowsAsync<DomainException>(() => service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", null, 1,
            new DateTime(2026, 12, 26, 3, 0, 0, DateTimeKind.Utc),
            new DateTime(2026, 12, 26, 2, 0, 0, DateTimeKind.Utc)), adminId, CancellationToken.None));
    }

    [Fact]
    public async Task Add_UnavailableMs_OptionalSortedAndValidated()
    {
        await using var database = await TestDatabase.CreateAsync();
        await using var context = database.CreateContext();
        var adminId = await TestSeed.UserIdAsync(context, TestSeed.AdminEmail);
        var service = new ReleaseLogService(context);
        var day = new DateTime(2026, 12, 26, 0, 0, 0, DateTimeKind.Utc);

        // AP-254：网站不可用时间（毫秒）可选写入，缺省为 NULL（历史记录）；查询可读回并按不可用时间排序。
        var measured = await service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", "20261226T120000Z", 1024,
            day.AddMinutes(10), day.AddMinutes(12), 3200), adminId, CancellationToken.None);
        await service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", "20261226T113000Z", 1024,
            day.AddMinutes(8), day.AddMinutes(9), 500), adminId, CancellationToken.None);
        var unrecorded = await service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", "20261226T110000Z", 1024,
            day.AddMinutes(5), day.AddMinutes(6)), adminId, CancellationToken.None);

        Assert.Equal(3200, measured.UnavailableMs);
        Assert.Null(unrecorded.UnavailableMs);

        var all = await service.QueryAsync(null, "startedAt", "desc", 1, 20, CancellationToken.None);
        Assert.Equal(3, all.Total);
        Assert.Equal(3200, all.Items[0].UnavailableMs);
        Assert.Null(all.Items[2].UnavailableMs);

        // SQL Server 升序时 NULL 排最前，只断言有实测值的记录顺序。
        var desc = await service.QueryAsync(null, "unavailable", "desc", 1, 20, CancellationToken.None);
        Assert.Equal(3200, desc.Items[0].UnavailableMs);
        var asc = await service.QueryAsync(null, "unavailable", "asc", 1, 20, CancellationToken.None);
        Assert.Equal(new long?[] { 500, 3200 }, asc.Items.Where(item => item.UnavailableMs != null).Select(item => item.UnavailableMs).ToArray());

        await Assert.ThrowsAsync<DomainException>(() => service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", null, 1, day.AddMinutes(1), day.AddMinutes(2), -1), adminId, CancellationToken.None));
        await Assert.ThrowsAsync<DomainException>(() => service.AddAsync(new CreateReleaseLogRequest(
            "Agent Pilot", null, 1, day.AddMinutes(1), day.AddMinutes(2), 61_000), adminId, CancellationToken.None));
    }
}
