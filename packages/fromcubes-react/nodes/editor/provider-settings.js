/**
 * Settings → Fromcubes: choose the CSS engine and the identity provider, and
 * keep the list of path prefixes the portal dialog offers.
 *
 * Exactly one provider per kind, shown as a radio list, so two can never be
 * active at once. Reads and writes `/fromcubes-react/providers`; the server
 * validates, persists to <userDir>/fromcubes/providers.json, and applies the
 * change (css: every portal rebuilds; identity: every portal session reloads).
 * A kind set in settings.js is shown locked.
 *
 * Node-RED shows a pane by the element id `red-ui-settings-tab-<pane id>`,
 * and calls get() every time the Settings tray opens — so each call builds
 * a fresh element and loads fresh data.
 */
(function () {
  "use strict";

  var PANE_ID = "fromcubes";
  var URL = "fromcubes-react/providers";
  var PATHS_URL = "fromcubes-react/paths";

  var KINDS = [
    {
      kind: "css",
      title: "CSS engine",
      hint: "Generates each portal's stylesheet at deploy. Changing it rebuilds every portal.",
      setting: "cssEngine",
    },
    {
      kind: "identity",
      title: "Identity provider",
      hint: "Who is behind a portal session — used by Portal Auth, auth-cast and per-user delivery.",
      setting: "identityProvider",
    },
  ];

  function errorText(xhr) {
    var body = xhr && xhr.responseJSON;
    return (body && body.error) || (xhr && xhr.statusText) || "request failed";
  }

  function renderKind(container, def, info, onPick) {
    var section = $('<div class="fc-ps-section"></div>').appendTo(container);
    $("<h3></h3>").text(def.title).appendTo(section);
    $('<p class="fc-ps-hint"></p>').text(def.hint).appendTo(section);

    if (info.locked) {
      $('<p class="fc-ps-note"></p>')
        .append($("<i></i>").addClass("fa fa-lock"))
        .append(document.createTextNode(" Set in settings.js (portalReact." + def.setting + ") — change it there."))
        .appendTo(section);
    }
    if (info.missing) {
      $('<p class="fc-ps-warn"></p>')
        .append($("<i></i>").addClass("fa fa-warning"))
        .append(
          document.createTextNode(
            ' "' +
              info.selected +
              '" is selected but not installed' +
              (def.kind === "identity" ? " — every session is anonymous." : " — portals are served without CSS."),
          ),
        )
        .appendTo(section);
    }

    var name = "fc-ps-" + def.kind;
    info.options.forEach(function (opt) {
      var inputId = name + "-" + opt.id.replace(/[^A-Za-z0-9_-]/g, "_");
      var row = $('<div class="red-ui-settings-row fc-ps-row"></div>').appendTo(section);
      var input = $('<input type="radio">')
        .attr({ id: inputId, name: name, value: opt.id })
        .prop("checked", opt.id === info.selected)
        .prop("disabled", info.locked || opt.missing || !!opt.problem)
        .appendTo(row);
      var label = $("<label></label>").attr("for", inputId).appendTo(row);
      $('<span class="fc-ps-id"></span>').text(opt.id).appendTo(label);
      $('<span class="fc-ps-module"></span>')
        .text(opt.missing ? "not installed" : opt.module)
        .appendTo(label);
      if (opt.label) $('<span class="fc-ps-label"></span>').text(opt.label).appendTo(label);
      if (opt.problem) $('<span class="fc-ps-problem"></span>').text(opt.problem).appendTo(label);
      input.on("change", function () {
        if (this.checked) onPick(def, opt.id, info.selected);
      });
    });
  }

  /**
   * Portals in the open flows per prefix (lowercase), the default included
   * under "". Counts what the editor holds, deployed or not.
   * @returns {Object<string, number>}
   */
  function prefixUsage() {
    var out = {};
    var pp = window.__fcPathPrefix;
    if (!pp || !RED.nodes || !RED.nodes.eachNode) return out;
    RED.nodes.eachNode(function (n) {
      if (n.type !== "portal-react") return;
      var r = pp.validatePathPrefix(n.pathPrefix);
      if (!r.ok) return;
      var key = r.isDefault ? "" : r.value.toLowerCase();
      out[key] = (out[key] || 0) + 1;
    });
    return out;
  }

  function portalsText(n) {
    return n ? n + (n === 1 ? " portal" : " portals") : "unused";
  }

  /**
   * Path prefixes section. The list only feeds the portal dialog's picker:
   * each portal keeps its own prefix, so removing one here moves nothing —
   * which the remove notice says, rather than asking first.
   * @param {jQuery} container
   * @returns {void}
   */
  function createPathsSection(container) {
    var section = $('<div class="fc-ps-section"></div>').appendTo(container);

    function render(info) {
      section.empty();
      $("<h3></h3>").text("Path prefixes").appendTo(section);
      $('<p class="fc-ps-hint"></p>')
        .text(
          "Offered in a portal's Sub-path box: /<prefix>/<sub-path>. Each portal saves its own prefix, " +
            "so changing this list moves no page.",
        )
        .appendTo(section);
      if (info.locked) {
        $('<p class="fc-ps-note"></p>')
          .append($("<i></i>").addClass("fa fa-lock"))
          .append(document.createTextNode(" Set in settings.js (portalReact.pathPrefixes) — change it there."))
          .appendTo(section);
      }
      (info.problems || []).forEach(function (p) {
        $('<p class="fc-ps-warn"></p>').text(p).appendTo(section);
      });

      var usage = prefixUsage();
      var defRow = $('<div class="red-ui-settings-row fc-ps-row fc-ps-prefix-row"></div>').appendTo(section);
      $('<span class="fc-ps-id"></span>')
        .text("/" + info.default + "/")
        .appendTo(defRow);
      $('<span class="fc-ps-module"></span>').text("default").appendTo(defRow);
      $('<span class="fc-ps-prefix-usage"></span>')
        .text(portalsText(usage[""] || 0))
        .appendTo(defRow);

      info.paths.forEach(function (p) {
        var row = $('<div class="red-ui-settings-row fc-ps-row fc-ps-prefix-row"></div>').appendTo(section);
        $('<span class="fc-ps-id"></span>')
          .text("/" + p + "/")
          .appendTo(row);
        var used = usage[p.toLowerCase()] || 0;
        $('<span class="fc-ps-prefix-usage"></span>').text(portalsText(used)).appendTo(row);
        if (!info.locked) {
          $('<button type="button" class="red-ui-button red-ui-button-small"></button>')
            .attr("title", "Remove /" + p + "/ from the list")
            .append($("<i></i>").addClass("fa fa-trash"))
            .on("click", function () {
              save(
                info.paths.filter(function (x) {
                  return x !== p;
                }),
                used
                  ? "/" + p + "/ removed from the list — " + portalsText(used) + " keep serving under it."
                  : "/" + p + "/ removed",
              );
            })
            .appendTo(row);
        }
      });

      if (info.locked) return;
      var add = $('<div class="red-ui-settings-row fc-ps-row fc-ps-prefix-add"></div>').appendTo(section);
      var input = $('<input type="text" placeholder="panel">').appendTo(add);
      var btn = $('<button type="button" class="red-ui-button"></button>')
        .append($("<i></i>").addClass("fa fa-plus"))
        .append(document.createTextNode(" Add"))
        .appendTo(add);
      var err = $('<p class="fc-ps-warn"></p>').hide().appendTo(section);
      function submit() {
        var pp = window.__fcPathPrefix;
        var raw = input.val();
        var r = pp ? pp.validatePathPrefix(raw) : { ok: true, value: String(raw).trim() };
        if (!r.ok) {
          err.text(r.error).show();
          return;
        }
        if (r.isDefault) {
          err.text("/" + info.default + "/ is the default and always offered.").show();
          return;
        }
        var exists = info.paths.some(function (x) {
          return x.toLowerCase() === r.value.toLowerCase();
        });
        if (exists) {
          err.text("/" + r.value + "/ is already in the list.").show();
          return;
        }
        save(info.paths.concat(r.value), "/" + r.value + "/ added");
      }
      btn.on("click", submit);
      input.on("keydown", function (e) {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        }
      });
      input.on("input", function () {
        err.hide();
      });
    }

    function load() {
      section.empty().append($('<p class="fc-ps-hint"></p>').text("Loading path prefixes…"));
      $.ajax({ url: PATHS_URL, method: "GET", dataType: "json" })
        .done(render)
        .fail(function (xhr) {
          section.empty();
          $('<p class="fc-ps-warn"></p>')
            .text("Cannot load path prefixes: " + errorText(xhr))
            .appendTo(section);
        });
    }

    function save(paths, message) {
      $.ajax({
        url: PATHS_URL,
        method: "PUT",
        contentType: "application/json",
        dataType: "json",
        data: JSON.stringify({ paths: paths }),
      })
        .done(function (data) {
          RED.notify(message, "success");
          render(data);
        })
        .fail(function (xhr) {
          RED.notify("Path prefixes not changed: " + errorText(xhr), "error");
          load();
        });
    }

    load();
  }

  function createPane() {
    var pane = $('<div class="red-ui-help fc-ps"></div>').attr("id", "red-ui-settings-tab-" + PANE_ID);
    var body = $('<div class="fc-ps-body"></div>').appendTo(pane);
    var pathsBody = $('<div class="fc-ps-body"></div>').appendTo(pane);

    function render(data) {
      body.empty();
      KINDS.forEach(function (def) {
        if (data[def.kind]) renderKind(body, def, data[def.kind], pick);
      });
    }

    function load() {
      body.empty().append($('<p class="fc-ps-hint"></p>').text("Loading…"));
      $.ajax({ url: URL, method: "GET", dataType: "json" })
        .done(render)
        .fail(function (xhr) {
          body.empty();
          $('<p class="fc-ps-warn"></p>')
            .text("Cannot load providers: " + errorText(xhr))
            .appendTo(body);
        });
    }

    function save(def, id) {
      $.ajax({
        url: URL,
        method: "PUT",
        contentType: "application/json",
        dataType: "json",
        data: JSON.stringify({ kind: def.kind, id: id }),
      })
        .done(function (data) {
          RED.notify(def.title + ": " + id, "success");
          render(data);
          // className completion follows the engine (portal-react.html).
          if (def.kind === "css" && window.__fcRefreshCssClasses) {
            window.__fcRefreshCssClasses();
          }
        })
        .fail(function (xhr) {
          RED.notify(def.title + " not changed: " + errorText(xhr), "error");
          load();
        });
    }

    // Identity decides who counts as logged in on every portal, and every
    // open portal tab reloads when it changes — so it asks first. CSS only
    // restyles, and applies straight away.
    function pick(def, id, previous) {
      if (def.kind !== "identity") {
        save(def, id);
        return;
      }
      var note = RED.notify(
        "<p>Switch the identity provider from <b>" +
          RED.utils.sanitize(previous) +
          "</b> to <b>" +
          RED.utils.sanitize(id) +
          "</b>?</p><p>This changes who counts as logged in on every portal. " +
          "Every open portal tab reloads.</p>",
        {
          modal: true,
          fixed: true,
          type: "warning",
          buttons: [
            {
              text: RED._("common.label.cancel"),
              click: function () {
                note.close();
                load(); // put the radio back on the provider still in force
              },
            },
            {
              text: "Switch",
              class: "primary",
              click: function () {
                note.close();
                save(def, id);
              },
            },
          ],
        },
      );
    }

    load();
    createPathsSection(pathsBody);
    return pane;
  }

  function init() {
    if (!window.RED || !RED.userSettings || typeof RED.userSettings.add !== "function") {
      return;
    }
    RED.userSettings.add({ id: PANE_ID, title: "Fromcubes", get: createPane });
  }

  if (window.RED && RED.userSettings) init();
  else $(init);
})();
