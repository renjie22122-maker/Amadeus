package io.amadeus.mobile;

import java.util.*;
import org.json.*;

/** Presentation for /v1/state inputs. The host checks scope and pending status again on submit. */
final class ApprovalText {
  enum Kind {
    QUESTION,
    VERIFY,
    PLAN,
    ACTION
  }

  final JSONObject item, payload, review, assessment;
  final Kind kind;
  final String failure;

  private ApprovalText(JSONObject item, JSONObject payload, Kind kind) {
    this.item = item;
    this.payload = payload;
    this.kind = kind;
    review = payload.optJSONObject("autoReview");
    assessment = review == null ? null : review.optJSONObject("assessment");
    failure = field(review, "failureCode");
  }

  static ApprovalText pending(JSONObject item) {
    if (item == null || !"pending".equals(field(item, "status")) || field(item, "id").isEmpty())
      return null;
    JSONObject p = item.optJSONObject("payload");
    if (p == null) return null;
    if ("question".equals(field(item, "kind")))
      return field(p, "question").isEmpty() ? null : new ApprovalText(item, p, Kind.QUESTION);
    if (!"approval".equals(field(item, "kind"))) return null;
    String action = field(p, "action");
    if ("resolve-effect".equals(action)) return new ApprovalText(item, p, Kind.VERIFY);
    if ("plan-review".equals(action)) return new ApprovalText(item, p, Kind.PLAN);
    // Older/unknown receipt shapes must never be labelled as a command to execute.
    if (p.has("effectId") || p.has("evidence")) return null;
    return new ApprovalText(item, p, Kind.ACTION);
  }

  static String field(JSONObject object, String key) {
    Object raw = object == null ? null : object.opt(key);
    return raw instanceof String && !((String) raw).trim().isEmpty() ? (String) raw : "";
  }

  String title() {
    return switch (kind) {
      case QUESTION -> "回答问题";
      case VERIFY -> "核对操作结果";
      case PLAN -> "核对任务计划";
      case ACTION -> "操作审批";
    };
  }

  String summary() {
    if (kind == Kind.QUESTION) return field(payload, "question");
    if (kind == Kind.VERIFY) return field(payload, "tool") + " · " + field(payload, "effectId");
    if (kind == Kind.PLAN) return planSummary();
    for (String key : new String[] {"command", "path", "capability", "name", "tool", "reason"}) {
      String value = field(payload, key);
      if (!value.isEmpty()) return value;
    }
    return "查看请求详情";
  }

  String planSummary() {
    JSONObject plan = payload.optJSONObject("plan");
    JSONArray tasks = plan == null ? null : plan.optJSONArray("tasks");
    if (tasks == null || tasks.length() == 0) return "";
    StringBuilder lines =
        new StringBuilder("计划版本 ")
            .append(plan.optInt("revision"))
            .append("  ·  ")
            .append(tasks.length())
            .append(" 步");
    for (int i = 0; i < tasks.length(); i++) {
      String title = field(tasks.optJSONObject(i), "title");
      if (title.isEmpty()) return "";
      lines.append("\n").append(i + 1).append(". ").append(title);
    }
    return lines.toString();
  }

  boolean canAccept() {
    if (kind == Kind.VERIFY)
      return !field(payload, "effectId").isEmpty() && !field(payload, "evidence").isEmpty();
    if (kind == Kind.PLAN) return !planSummary().isEmpty() && !field(payload, "planHash").isEmpty();
    if (kind == Kind.QUESTION) return true;
    for (String key : new String[] {"command", "path", "capability", "tool", "name", "id"})
      if (!field(payload, key).isEmpty()) return true;
    for (String key : new String[] {"files", "fileChanges"}) {
      JSONArray files = payload.optJSONArray(key);
      if (files != null && files.length() > 0) return true;
    }
    return false;
  }

  String risk() {
    if (kind != Kind.ACTION) return "";
    if (!failure.isEmpty()) {
      return switch (failure) {
        case "REVIEW_AUTHORITY_CHANGED", "REVIEW_MESSAGES_CHANGED" -> "依据已变化，旧审核已失效";
        case "REVIEW_USER_STOP" -> "审核已停止";
        case "UNVERIFIED_PROCESS_OWNER", "UNSCOPED_PROCESS_TERMINATION" -> "高风险 · 进程范围未核实";
        case "REVIEW_TIMEOUT" -> "审核超时，影响待核实";
        default -> "审核未完成，影响待核实";
      };
    }
    if (payload.optBoolean("processControl")) return "高风险 · 进程控制";
    String risk = field(assessment, "risk");
    if (risk.equals("critical") || risk.equals("high")) return "高风险";
    if (payload.optBoolean("forceManual") || payload.optBoolean("forceHuman")) return "需要人工确认";
    if (review != null
        && "Authorization context or action changed during review; review again with current evidence."
            .equals(field(review, "reason"))) return "依据已变化，旧审核已失效";
    if (assessment == null
        || !assessment.optBoolean("bounded")
        || !assessment.optBoolean("effectsKnown")) return "影响待核实";
    if (assessment.optBoolean("securityChange") || assessment.optBoolean("sensitiveData"))
      return "注意敏感操作";
    if (!"explicit".equals(field(assessment, "authorization"))
        && !"implicit".equals(field(assessment, "authorization"))) return "需要确认授权";
    if (!incompleteSources().isEmpty()) return "资料不完整，需核对";
    return switch (risk) {
      case "low" -> "审核提示 · 低风险";
      case "medium" -> "注意操作范围";
      default -> "影响待核实";
    };
  }

  String warnings() {
    List<String> notes = new ArrayList<>();
    String backend = field(payload, "backend");
    if (backend.equals("approval-host")) notes.add("宿主命令可访问当前账号的文件与网络，工作目录不提供隔离。");
    if (backend.equals("media-service")) {
      Object cost = payload.opt("estimatedUsd");
      notes.add("将内容发送给媒体服务，" + (cost instanceof Number ? "预计 " + cost + " 美元。" : "可能产生费用。"));
    }
    if (assessment != null && failure.isEmpty()) {
      if (!assessment.optBoolean("bounded", true)) notes.add("操作范围尚未界定。");
      if (!assessment.optBoolean("effectsKnown", true)) notes.add("完整影响尚未核实。");
      if (assessment.optBoolean("sensitiveData")) notes.add("涉及敏感数据。");
      if (assessment.optBoolean("securityChange")) notes.add("涉及安全设置变更。");
    }
    notes.addAll(incompleteSources());
    return String.join("\n", notes);
  }

  private List<String> incompleteSources() {
    List<String> notes = new ArrayList<>();
    JSONArray refs = review == null ? null : review.optJSONArray("sourceEvidence");
    if (refs != null)
      for (int i = 0; i < refs.length(); i++) {
        JSONObject ref = refs.optJSONObject(i);
        if (ref != null && (!"read".equals(field(ref, "status")) || ref.optBoolean("truncated")))
          notes.add("资料读取不完整 · " + field(ref, "path"));
      }
    return notes;
  }

  String reviewReason() {
    if (!failure.isEmpty() || risk().contains("已失效")) return "";
    String reason = field(assessment, "reason");
    return reason.isEmpty() ? field(review, "reason") : reason;
  }

  List<String> choices() {
    List<String> answers = new ArrayList<>();
    JSONArray list = payload.optJSONArray("options");
    if (kind == Kind.QUESTION && list != null)
      for (int i = 0; i < Math.min(8, list.length()); i++) {
        Object choice = list.opt(i);
        if (choice instanceof String value && !value.trim().isEmpty() && value.length() <= 10000)
          answers.add(value);
      }
    return answers;
  }

  String acceptLabel() {
    return switch (kind) {
      case QUESTION -> "提交回答";
      case VERIFY -> "已核实结果";
      case PLAN -> "同意此版计划";
      case ACTION -> "仅本次允许";
    };
  }
}
