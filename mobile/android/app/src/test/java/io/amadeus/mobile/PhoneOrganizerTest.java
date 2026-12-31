package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.util.*;
import org.json.*;
import org.junit.Test;

public class PhoneOrganizerTest {
  @Test
  public void controlAndRegularPhoneToolsStaySeparate() throws Exception {
    JSONArray remote =
        new JSONArray()
            .put("todo.create")
            .put("screen.read")
            .put("screen.home")
            .put("location.current")
            .put("app.open");
    JSONArray ordinary = PhoneActions.localTools(remote, false);
    Set<String> before = new HashSet<>();
    for (int i = 0; i < ordinary.length(); i++) before.add(ordinary.getString(i));
    assertEquals(
        Set.of(
            "todo.create",
            "location.current",
            "todo.list",
            "todo.complete",
            "notes.list",
            "notes.create"),
        before);
    JSONArray control = PhoneActions.localTools(remote, true);
    Set<String> after = new HashSet<>();
    for (int i = 0; i < control.length(); i++) after.add(control.getString(i));
    assertEquals(
        Set.of(
            "app.open",
            "screen.read",
            "screen.tap",
            "screen.home",
            "screen.back",
            "screen.input",
            "screen.click",
            "screen.swipe",
            "screen.scroll"),
        after);
    assertEquals(5, remote.length());
  }

  @Test
  public void noteUsesLibraryFieldsAndShowsBoundedPreviews() throws Exception {
    JSONObject args = new JSONObject().put("title", " 会议 ").put("content", "工作事项");
    JSONObject note = PhoneOrganizer.note("a", args);
    assertEquals("会议", note.getString("name"));
    assertEquals("工作事项", note.getString("text"));
    args.put("content", JSONObject.NULL);
    assertThrows(IllegalArgumentException.class, () -> PhoneOrganizer.note("b", args));
    JSONObject large = new JSONObject().put("name", "旧笔记").put("text", "x".repeat(700));
    Map<String, String> library =
        Map.of("a", note.toString(), "b", large.toString(), "broken", "invalid");
    JSONObject first = PhoneOrganizer.notes(library, new JSONObject().put("limit", 1));
    assertEquals(1, first.getInt("unreadable"));
    assertEquals("a", first.getJSONArray("items").getJSONObject(0).getString("id"));
    JSONObject next =
        PhoneOrganizer.notes(library, new JSONObject().put("offset", first.getInt("nextOffset")));
    assertFalse(next.has("nextOffset"));
    JSONObject entry = next.getJSONArray("items").getJSONObject(0);
    assertTrue(entry.getBoolean("truncated"));
    assertEquals(600, entry.getString("content").length());
  }

  @Test
  public void todoCompletionPreservesNewEntriesAndSupportsOlderRecords() throws Exception {
    JSONArray stored = new JSONArray().put(new JSONObject().put("id", "a").put("title", "第一条"));
    PhoneOrganizer.addTodo(stored, "b", "第二条");
    PhoneOrganizer.addTodo(stored, "b", "第二条");
    PhoneOrganizer.setTodo(stored, "a", true);
    assertEquals(2, stored.length());
    assertTrue(stored.getJSONObject(0).getBoolean("done"));
    assertFalse(stored.getJSONObject(1).getBoolean("done"));
    assertThrows(
        IllegalArgumentException.class, () -> PhoneOrganizer.setTodo(stored, "missing", true));
    assertThrows(IllegalArgumentException.class, () -> PhoneOrganizer.addTodo(stored, "b", "不同内容"));
    assertEquals(
        "b",
        PhoneOrganizer.todos(stored, new JSONObject())
            .getJSONArray("items")
            .getJSONObject(0)
            .getString("id"));
  }
}
