package io.amadeus.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class ControlRulesTest {
  @Test
  public void onlyOneFreshViewOfTheChosenApplicationCanBeUsed() {
    assertTrue(ControlRules.fresh("app", "app", "r", "r", "r", 12));
    assertFalse(ControlRules.fresh("app", "elsewhere", "r", "r", "r", 12));
    assertFalse(ControlRules.fresh("app", "app", "r", "r", "new", 12));
    assertFalse(ControlRules.fresh("app", "app", null, "r", "r", 12));
    assertFalse(ControlRules.fresh("app", "app", "r", "r", "r", 60000));
    assertFalse(ControlRules.fresh("app", "app", "r", "r", "r", -1));
    assertFalse(ControlRules.fresh("app", "app", "r", "wrong", "r", 3));
  }

  @Test
  public void sensitiveTargetsAndInvalidCoordinatesAreRejected() {
    for (String p :
        new String[] {
          "self",
          "com.android.settings",
          "com.android.systemui",
          "com.google.android.permissioncontroller",
          "com.android.packageinstaller",
          "android",
          "com.example.bank.client",
          "com.eg.android.AlipayGphone.wallet",
          "com.google.android.apps.authenticator.authenticator2",
          "com.paypal.android.p2pmobile"
        }) assertFalse(ControlRules.allowedPackage(p, "self"));
    assertTrue(ControlRules.allowedPackage("com.android.calculator2", "self"));
    for (String t :
        new String[] {
          "支付密码", "Verification code", "输入验证码", "Passcode", "银行卡", "security code", "信用卡"
        }) assertTrue(ControlRules.privateText(t));
    for (String t : new String[] {"确认订单", "删除联系人", "Send message", "提交", "允许"})
      assertTrue(ControlRules.manual(t));
    assertFalse(ControlRules.manual("打开详细信息"));
    assertFalse(ControlRules.inside(Double.NaN, 2, 300, 400));
    assertFalse(ControlRules.inside(2, 400, 300, 400));
    assertTrue(ControlRules.inside(20, 22, 300, 400));
  }
}
