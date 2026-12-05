// Paste this file into MongoDB Compass Mongosh after selecting the target DB.
// Run once with EXECUTE = false, review the users/groups, then set it to true.

const EXECUTE = false
const MIGRATION_ID = "delivered-request-export-permission-2026-12-05-v1"
const SEARCH_PERMISSION = "api.deliveredrequests.search-requests"
const EXPORT_PERMISSION = "api.deliveredrequests.export-xlsx"
const now = new Date()

const permission = {
  key: EXPORT_PERMISSION,
  label: "GET /deliveredrequests/export/xlsx",
  description: "Xuất báo cáo hàng xuất kho theo khoảng thời gian",
  module: "deliveredrequests",
  source: {
    method: "GET",
    path: "/deliveredrequests/export/xlsx",
    handler: "exportRequestsXlsx"
  }
}

const users = db.users
  .find(
    { permissions: SEARCH_PERMISSION },
    { _id: 1, username: 1, permissions: 1 }
  )
  .toArray()

const groups = db.permissiongroups
  .find(
    { permissionKeys: SEARCH_PERMISSION },
    { _id: 1, key: 1, permissionKeys: 1 }
  )
  .toArray()

printjson({
  migrationId: MIGRATION_ID,
  execute: EXECUTE,
  permission,
  userCount: users.length,
  users: users.map((user) => ({
    userId: user._id,
    username: user.username,
    alreadyHasExportPermission: (user.permissions || []).includes(
      EXPORT_PERMISSION
    )
  })),
  groups: groups.map((group) => ({
    key: group.key,
    alreadyHasExportPermission: (group.permissionKeys || []).includes(
      EXPORT_PERMISSION
    )
  }))
})

if (!EXECUTE) {
  print("Dry run only. Review the plan, change EXECUTE to true, and run again.")
} else {
  db.permissions.updateOne(
    { key: EXPORT_PERMISSION },
    {
      $set: { ...permission, updatedAt: now },
      $setOnInsert: { createdAt: now }
    },
    { upsert: true }
  )

  const userResult = db.users.updateMany(
    { permissions: SEARCH_PERMISSION },
    {
      $addToSet: { permissions: EXPORT_PERMISSION },
      $set: { updatedAt: now }
    }
  )
  const groupResult = db.permissiongroups.updateMany(
    { permissionKeys: SEARCH_PERMISSION },
    {
      $addToSet: { permissionKeys: EXPORT_PERMISSION },
      $set: { updatedAt: now }
    }
  )

  printjson({
    ok: true,
    migrationId: MIGRATION_ID,
    permissionKey: EXPORT_PERMISSION,
    usersUpdated: userResult.modifiedCount,
    groupsUpdated: groupResult.modifiedCount
  })
}
