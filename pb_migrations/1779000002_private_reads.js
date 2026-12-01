/// <reference path="../pb_data/types.d.ts" />

(() => {
  const member = "group.group_members_via_group.user ?= @request.auth.id";
  const rules = {
    needs: "owner = @request.auth.id || group_needs_via_need.group.group_members_via_group.user ?= @request.auth.id",
    users: "id = @request.auth.id || group_members_via_user.group.group_members_via_group.user ?= @request.auth.id",
    groups: "group_members_via_group.user ?= @request.auth.id",
    group_members: member,
    group_needs: member,
    group_praying: member,
    group_days: member,
  };

  function saveRules(app, requireAuth) {
    for (const [name, previous] of Object.entries(rules)) {
      const collection = app.findCollectionByNameOrId(name);
      // Без входа PocketBase может сравнить отсутствие связанной записи с пустым id гостя.
      // Правило просмотра проверяется и при скачивании защищённых фотографий.
      const rule = requireAuth ? `@request.auth.id != "" && (${previous})` : previous;
      collection.listRule = rule;
      collection.viewRule = rule;
      app.save(collection);
    }
  }

  migrate((app) => saveRules(app, true), (app) => saveRules(app, false));
})();
