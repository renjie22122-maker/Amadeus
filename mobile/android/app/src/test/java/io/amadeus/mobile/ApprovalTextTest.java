package io.amadeus.mobile;

import static org.junit.Assert.*;

import java.util.*;
import org.json.*;
import org.junit.Test;

public class ApprovalTextTest {
  private JSONObject item(String kind, JSONObject payload) throws Exception {
    return new JSONObject()
        .put("status", "pending")
        .put("kind", kind)
        .put("id", "a")
        .put("payload", payload);
  }

  @Test
  public void pendingOnlyAndNoUnknownReceipt() throws Exception {
    JSONObject p = new JSONObject().put("command", "echo hi");
    assertNull(ApprovalText.pending(null));
    assertNull(ApprovalText.pending(item("approval", p).put("status", "deferred")));
    assertNull(ApprovalText.pending(item("approval", p).put("id", " ")));
    assertNull(ApprovalText.pending(item("unknown", p)));
    assertNull(ApprovalText.pending(item("approval", p.put("effectId", "a"))));
    assertFalse(ApprovalText.pending(item("approval", new JSONObject())).canAccept());
  }

  @Test
  public void verificationNeedsEvidenceAndNeverSaysExecute() throws Exception {
    JSONObject p =
        new JSONObject()
            .put("action", "resolve-effect")
            .put("effectId", "x")
            .put("tool", "write_file");
    assertFalse(ApprovalText.pending(item("approval", p)).canAccept());
    ApprovalText q = ApprovalText.pending(item("approval", p.put("evidence", "已核对 SHA-256")));
    assertTrue(q.canAccept());
    assertEquals(ApprovalText.Kind.VERIFY, q.kind);
    assertEquals("", q.risk());
    assertEquals("已核实结果", q.acceptLabel());
  }

  @Test
  public void questionsDoNotBecomeApprovals() throws Exception {
    JSONObject p =
        new JSONObject()
            .put("question", "想用哪种方案？")
            .put(
                "options",
                new JSONArray().put("方案一").put(1).put("").put(JSONObject.NULL).put("方案二"));
    ApprovalText q = ApprovalText.pending(item("question", p));
    assertEquals(ApprovalText.Kind.QUESTION, q.kind);
    assertEquals(List.of("方案一", "方案二"), q.choices());
    assertEquals("提交回答", q.acceptLabel());
    assertNull(ApprovalText.pending(item("question", new JSONObject())));
  }

  @Test
  public void obsoleteReviewCannotAppearSafe() throws Exception {
    JSONObject a =
        new JSONObject()
            .put("risk", "low")
            .put("bounded", true)
            .put("effectsKnown", true)
            .put("authorization", "explicit")
            .put("reason", "读取本地文件");
    JSONObject review = new JSONObject().put("assessment", a);
    JSONObject p =
        new JSONObject()
            .put("command", "dir")
            .put("backend", "approval-host")
            .put("autoReview", review);
    ApprovalText low = ApprovalText.pending(item("approval", p));
    assertEquals("仅本次允许", low.acceptLabel());
    assertTrue(low.risk().contains("低风险"));
    assertTrue(low.warnings().contains("工作目录"));
    assertEquals("读取本地文件", low.reviewReason());
    review.put("failureCode", "REVIEW_AUTHORITY_CHANGED");
    ApprovalText changed = ApprovalText.pending(item("approval", p));
    assertFalse(changed.risk().contains("低风险"));
    assertEquals("", changed.reviewReason());
  }

  @Test
  public void disclosedRisksAndEvidenceGaps() throws Exception {
    JSONObject a =
        new JSONObject()
            .put("risk", "critical")
            .put("sensitiveData", true)
            .put("effectsKnown", false);
    JSONObject review =
        new JSONObject()
            .put("assessment", a)
            .put(
                "sourceEvidence",
                new JSONArray()
                    .put(new JSONObject().put("path", "任务.py").put("status", "unavailable")));
    JSONObject p =
        new JSONObject()
            .put("backend", "media-service")
            .put("estimatedUsd", 1.2)
            .put("autoReview", review);
    ApprovalText q = ApprovalText.pending(item("approval", p));
    assertTrue(q.risk().contains("高风险"));
    assertTrue(q.warnings().contains("任务.py"));
    assertTrue(q.warnings().contains("1.2 美元"));
    assertTrue(q.warnings().contains("敏感"));
  }

  @Test
  public void plansMustContainHashAndContent() throws Exception {
    JSONObject p =
        new JSONObject().put("action", "plan-review").put("plan", new JSONObject().put("id", "w"));
    assertFalse(ApprovalText.pending(item("approval", p.put("planHash", "digest"))).canAccept());
    p.remove("planHash");
    p.getJSONObject("plan")
        .put("revision", 2)
        .put("tasks", new JSONArray().put(new JSONObject().put("title", "检查附件")));
    assertFalse(ApprovalText.pending(item("approval", p)).canAccept());
    ApprovalText q = ApprovalText.pending(item("approval", p.put("planHash", "digest")));
    assertTrue(q.canAccept());
    assertTrue(q.summary().contains("检查附件"));
    assertEquals("同意此版计划", q.acceptLabel());
  }
}
