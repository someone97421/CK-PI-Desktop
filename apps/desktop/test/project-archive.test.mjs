import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_VISIBLE_SESSION_COUNT,
  buildProjectIndex,
  countProjectSessions,
  displayedProjectSessions,
  filterArchiveItems,
  groupArchiveRows,
  hasRootRemovalConflict,
  neighborPath,
  nextArchiveOpenPath,
  projectBucket,
  projectDeletionPaths,
  projectGroupForPath,
  projectMatchesQuery,
  sessionMatchesIndexProject,
  sessionMatchesQuery,
  sessionTimestamp,
  shortenPath,
} from "../src/lib/project-archive.ts";

test("the archive never hides archived rows behind a filter", () => {
  const grouped = groupArchiveRows(
    [
      {
        path: "/a",
        name: "A",
        openedAt: 3,
        groupId: "a",
        roots: [{ path: "/a", name: "A", position: 0 }],
        legacy: false,
        pinned: true,
      },
      {
        path: "/b",
        name: "B",
        openedAt: 2,
        groupId: "b",
        roots: [{ path: "/b", name: "B", position: 0 }],
        legacy: false,
      },
      {
        path: "/c",
        name: "C",
        openedAt: 1,
        groupId: "c",
        roots: [{ path: "/c", name: "C", position: 0 }],
        legacy: false,
        archived: true,
      },
    ],
    "recent",
  );
  assert.deepEqual(
    grouped.map((group) => [group.id, group.rows.map((row) => row.path)]),
    [
      ["pinned", ["/a"]],
      ["projects", ["/b"]],
      ["archived", ["/c"]],
    ],
  );
  assert.equal(projectBucket({ archived: true, pinned: true, path: "/c", name: "C", openedAt: 0, groupId: "c", roots: [], legacy: false }), "archived");
});

test("search keeps a project when a session title matches", () => {
  const items = [
    {
      path: "/repo",
      name: "repo",
      openedAt: 1,
      groupId: "g",
      roots: [{ path: "/repo", name: "repo", position: 0 }],
      legacy: false,
    },
    {
      path: "/other",
      name: "other",
      openedAt: 2,
      groupId: "o",
      roots: [{ path: "/other", name: "other", position: 0 }],
      legacy: false,
    },
  ];
  const sessions = [
    {
      id: "s1",
      title: "Fix notarization",
      projectPath: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ];
  const filtered = filterArchiveItems(items, sessions, "notarization");
  assert.deepEqual(
    filtered.map((item) => item.path),
    ["/repo"],
  );
  assert.equal(projectMatchesQuery(items[0], "notarization"), false);
  assert.equal(sessionMatchesQuery(sessions[0], "notarization"), true);
  assert.equal(sessionMatchesIndexProject(sessions[0], items[0]), true);
  const shown = displayedProjectSessions(sessions, items[0], "notarization");
  assert.equal(shown.sessionSearchMatch, true);
  assert.equal(shown.displayed[0]?.id, "s1");
});

test("the arrow keys walk the rows the user can see", () => {
  const rows = [
    { path: "/a", name: "A", openedAt: 1, groupId: "a", roots: [], legacy: false },
    { path: "/b", name: "B", openedAt: 2, groupId: "b", roots: [], legacy: false },
  ];
  assert.equal(neighborPath(rows, "/a", 1), "/b");
  assert.equal(neighborPath(rows, "/b", 1), "/b");
  assert.equal(neighborPath(rows, "/b", -1), "/a");
  // With nothing open yet the first key press lands on the first row, either
  // direction, and an empty index has nowhere to go.
  assert.equal(neighborPath(rows, null, 1), "/a");
  assert.equal(neighborPath(rows, null, -1), "/a");
  assert.equal(neighborPath([], null, 1), null);
});

test("附加目录只匹配唯一所属项目，主目录优先于共享关系", () => {
  const a = { primaryPath: "/a", roots: [{ path: "/a" }, { path: "/shared" }] };
  const b = { primaryPath: "/b", roots: [{ path: "/b" }, { path: "/shared" }] };
  const owner = { primaryPath: "/shared", roots: [{ path: "/shared" }] };

  assert.equal(projectGroupForPath([a], "/shared/"), a);
  assert.equal(projectGroupForPath([a, b], "/shared"), undefined);
  assert.equal(projectGroupForPath([a, b, owner], "/shared"), owner);
  assert.equal(projectGroupForPath([a], "/missing"), undefined);
});

test("the index merges durable groups ahead of recents and session seeds", () => {
  const items = buildProjectIndex({
    durableProjects: [
      {
        id: "g1",
        name: "Desktop",
        primaryPath: "/Users/lan/PI-Desktop",
        roots: [
          { path: "/Users/lan/PI-Desktop", name: "PI-Desktop", position: 0 },
          { path: "/Users/lan/docs", name: "docs", position: 1 },
        ],
        lastOpenedAt: 10,
        pinned: false,
      },
    ],
    recents: [{ path: "/Users/lan/PI-Desktop", name: "old", openedAt: 50 }],
    sessionProjects: [{ path: "/tmp/scratch", name: "scratch", updatedAt: 20 }],
    workspace: { path: "/Users/lan/PI-Desktop", name: "Desktop" },
    projectMeta: {
      "/Users/lan/PI-Desktop": { pinned: true },
      "/tmp/scratch": { archived: true },
    },
  });
  assert.equal(items[0]?.groupId, "g1");
  assert.equal(items[0]?.pinned, true);
  assert.equal(items[0]?.name, "Desktop");
  assert.equal(items[0]?.roots.length, 2);
  assert.equal(items[1]?.archived, true);
  assert.equal(shortenPath("/Users/lan/PI-Desktop"), "~/PI-Desktop");
  assert.equal(INITIAL_VISIBLE_SESSION_COUNT, 8);
  assert.ok(sessionTimestamp("2026-01-02T00:00:00.000Z") > 0);
});

test("one row click opens that row's card and closes the open one", () => {
  // Nothing is expanded to begin with, so the first click opens a card.
  assert.equal(nextArchiveOpenPath(null, "/a"), "/a");
  // Any other row takes the open card with it.
  assert.equal(nextArchiveOpenPath("/a", "/b"), "/b");
  // Clicking the open row closes it again. This is the path the index was
  // missing: the click re-selected the row and the card stayed up.
  assert.equal(nextArchiveOpenPath("/a", "/a"), null);
  assert.equal(nextArchiveOpenPath(null, "/a"), "/a");
});

test("共享目录可按路径搜索，会话标题与数量只归属于主项目", () => {
  const owner = {
    id: "owner", name: "Owner", primaryPath: "/shared", lastOpenedAt: 0,
    roots: [{ path: "/shared", name: "Shared", position: 0 }],
  };
  const borrower = {
    id: "borrower", name: "Borrower", primaryPath: "/borrower", lastOpenedAt: 0,
    roots: [
      { path: "/borrower", name: "Borrower", position: 0 },
      { path: "/shared", name: "Shared", position: 1 },
    ],
  };
  const sharedSession = { id: "s1", title: "Find this conversation", projectPath: "/shared" };
  const sessions = [sharedSession];
  for (const durableProjects of [[borrower, owner], [owner, borrower]]) {
    const items = buildProjectIndex({
      durableProjects, recents: [], sessionProjects: [{ path: "/shared", updatedAt: 50 }],
      projectMeta: {},
    });
    const ownerItem = items.find((item) => item.groupId === owner.id);
    const borrowerItem = items.find((item) => item.groupId === borrower.id);
    assert.equal(ownerItem.openedAt, 50);
    assert.equal(borrowerItem.openedAt, 0);
    assert.equal(countProjectSessions(items, sessions).get("/borrower"), 0);
    assert.deepEqual(filterArchiveItems(items, sessions, "Find this conversation"), [ownerItem]);
    assert.equal(filterArchiveItems(items, [], "/shared").length, 2);
    const owned = projectDeletionPaths(ownerItem, durableProjects);
    const borrowed = projectDeletionPaths(borrowerItem, durableProjects);
    assert.deepEqual([...borrowed], ["/borrower"]);
    assert.deepEqual(displayedProjectSessions(sessions, ownerItem, "", owned).displayed, sessions);
    assert.deepEqual(displayedProjectSessions(sessions, borrowerItem, "", borrowed).displayed, []);
  }
});

test("group deletion keeps secondary roots shared by multiple projects even without a primary owner", () => {
  const root = (path, position) => ({ path, name: path, position });
  const target = {
    groupId: "target",
    path: "/target",
    roots: [root("/target", 0), root("/shared/", 1), root("/exclusive/", 2)],
  };
  const groups = [
    { id: "target", primaryPath: "/target", roots: target.roots },
    { id: "other", primaryPath: "/other", roots: [root("/other", 0), root("/shared", 1)] },
    { id: "legacy", primaryPath: "/exclusive", legacy: true, roots: [root("/exclusive", 0)] },
  ];
  assert.deepEqual([...projectDeletionPaths(target, groups)], ["/target", "/exclusive"]);
  assert.equal(hasRootRemovalConflict("/shared", groups), true);
  assert.equal(hasRootRemovalConflict("/target", groups), false);
  const withOwner = [...groups, {
    id: "owner", primaryPath: "/shared", roots: [root("/shared", 0)],
  }];
  assert.equal(hasRootRemovalConflict("/shared", withOwner), false);
  assert.equal(hasRootRemovalConflict("/target", withOwner), false);
  assert.equal(hasRootRemovalConflict("/other", withOwner), false);
});

test("同一目录的项目独立合并、计数、搜索、归档和删除", () => {
  const projectKey = "local-project:19cb2746-01c4-4ad3-8b16-95705a3f7a8a";
  const original = { id: "a", primaryPath: "/repo", name: "原项目", lastOpenedAt: 2,
    roots: [{ path: "/repo", name: "repo", position: 0 }] };
  const duplicate = { ...original, id: "b", projectKey, name: "新项目" };
  const sessions = [
    { id: "a1", title: "原会话", projectPath: "/repo" },
    { id: "b1", title: "新会话", projectPath: "/repo", projectKey },
  ];
  const durableProjects = [duplicate, original];
  const items = buildProjectIndex({ durableProjects,
    recents: [{ path: projectKey, directory: "/repo", openedAt: 5 }],
    sessionProjects: [{ path: projectKey, directory: "/repo", updatedAt: 7 }],
    workspace: { path: "/repo", projectKey }, projectMeta: { [projectKey]: { archived: true, name: "改名" } },
  });
  assert.equal(items.length, 2);
  const [copy, first] = items;
  assert.equal(copy.path, projectKey);
  assert.equal(copy.directory, "/repo");
  assert.equal(copy.name, "改名");
  assert.equal(copy.archived, true);
  assert.equal(first.name, "原项目");
  assert.equal(first.openedAt, 2);
  assert.equal(first.archived, false);
  assert.equal(projectGroupForPath(durableProjects, "/repo"), original);
  assert.equal(projectGroupForPath(durableProjects, projectKey), duplicate);
  assert.equal(projectGroupForPath([duplicate], "/repo"), undefined);
  assert.deepEqual([...projectDeletionPaths(copy, [duplicate])], [projectKey]);
  assert.deepEqual([...projectDeletionPaths(first, durableProjects)], ["/repo"]);
  assert.deepEqual([...countProjectSessions(items, sessions)], [[projectKey, 1], ["/repo", 1]]);
  assert.deepEqual(filterArchiveItems(items, sessions, "新会话"), [copy]);
  assert.deepEqual(filterArchiveItems(items, sessions, projectKey), []);
  assert.deepEqual(displayedProjectSessions(sessions, copy, "").displayed, [sessions[1]]);
});
