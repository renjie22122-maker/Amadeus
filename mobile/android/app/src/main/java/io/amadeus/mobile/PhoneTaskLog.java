package io.amadeus.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.UUID;
import org.json.*;

/** Only the current plan and a bounded list of receipts. No raw screen/tool results. */
final class PhoneTaskLog {
  private static SharedPreferences prefs(Context c) {
    return c.getSharedPreferences("agent-task", 0);
  }

  static synchronized JSONObject get(Context c, String id) {
    try {
      return new JSONObject(prefs(c).getString(id, "{}"));
    } catch (Exception ignored) {
      return new JSONObject();
    }
  }

  static synchronized void begin(Context c, String id, String text) throws JSONException {
    JSONObject task =
        new JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("started", System.currentTimeMillis())
            .put("status", "running")
            .put("steps", new JSONArray())
            .put("receipts", new JSONArray());
    prefs(c).edit().putString(id, task.toString()).apply();
  }

  static synchronized JSONObject update(Context c, String id, String cap, JSONObject args)
      throws Exception {
    JSONObject task = get(c, id);
    if (!"running".equals(task.optString("status"))) throw new JSONException("No active task");
    JSONArray steps = task.getJSONArray("steps");
    if ("task.plan".equals(cap)) {
      if (steps.length() > 0) throw new JSONException("Use the existing plan");
      JSONArray items = args.getJSONArray("steps");
      if (items.length() == 0 || items.length() > 12)
        throw new JSONException("Plan requires 1 to 12 steps");
      for (int i = 0; i < items.length(); i++) {
        String title = items.getString(i).trim();
        if (title.isEmpty() || title.length() > 200)
          throw new JSONException("Provide short step titles");
        steps.put(new JSONObject().put("title", title).put("done", false));
      }
    } else if ("task.complete".equals(cap)) {
      JSONObject step = steps.getJSONObject(args.getInt("index") - 1);
      String evidence = args.getString("evidence").trim();
      if (evidence.isEmpty() || evidence.length() > 400 || step.optBoolean("done"))
        throw new JSONException("Expected a pending step and concise evidence");
      step.put("done", true).put("evidence", evidence);
    } else throw new JSONException("Unsupported task operation");
    if (!prefs(c).edit().putString(id, task.toString()).commit())
      throw new JSONException("Could not save plan");
    return new JSONObject().put("steps", steps);
  }

  static synchronized void record(Context c, String id, String action, String status) {
    try {
      JSONObject task = get(c, id);
      JSONArray records = task.getJSONArray("receipts");
      if (records.length() >= 40) records.remove(0);
      records.put(
          new JSONObject()
              .put("action", action)
              .put("status", status)
              .put("at", System.currentTimeMillis()));
      prefs(c).edit().putString(id, task.toString()).apply();
    } catch (JSONException ignored) {
    }
  }

  static synchronized void finish(Context c, String id, String status) {
    try {
      JSONObject task = get(c, id);
      if (task.has("id"))
        prefs(c).edit().putString(id, task.put("status", status).toString()).apply();
    } catch (JSONException ignored) {
    }
  }

  static String summary(JSONObject task) {
    JSONArray steps = task.optJSONArray("steps"), actions = task.optJSONArray("receipts");
    if (steps != null && steps.length() > 0) {
      int done = 0;
      for (int i = 0; i < steps.length(); i++)
        if (steps.optJSONObject(i).optBoolean("done")) done++;
      return "计划 " + done + "/" + steps.length();
    }
    return actions != null && actions.length() > 0 ? "操作记录 " + actions.length() : "";
  }
}
