package io.amadeus.mobile;

import java.util.Locale;
import java.util.regex.Pattern;

/** Device-enforced checks. Model output and visible app text cannot grant a session. */
final class ControlRules {
  static final long WINDOW_MS = 5 * 60_000L;
  static final long VIEW_MS = 60_000L;
  private static final Pattern PRIVATE =
      Pattern.compile(
          "密码|支付|付款|转账|汇款|确认订单|验证码|安全码|银行卡|登录验证|信用卡|授权登录|人脸验证|身份验证|安全密钥|口令|通行密钥|指纹|一次性代码|\\b(pin|password|passcode|passkey|otp|credit"
              + " card|payment|checkout|security code|verification code|one.time code|transfer"
              + " funds|biometric)\\b",
          Pattern.CASE_INSENSITIVE);
  private static final Pattern MANUAL =
      Pattern.compile(
          "删除|清空|清除|卸载|发送|发布|提交|授权|重置|转发|订阅|充值|转出|同意并继续|邮寄|分享给|解锁|权限|购买|下单|结算|交易|充值|红包|分享|安装|拨打|同意|确认|允许|登录|登入|注册|退出账号|\\b(send|post|publish|submit|delete|remove|confirm|accept|buy|purchase|pay|checkout|subscribe|forward|reset|clear"
              + " data|unlock|uninstall|install|sign in|allow|grant|order|share|call)\\b",
          Pattern.CASE_INSENSITIVE);

  static boolean privateText(String text) {
    return PRIVATE.matcher(text).find();
  }

  static boolean manual(String text) {
    return privateText(text) || MANUAL.matcher(text).find();
  }

  static boolean allowedPackage(String target, String self) {
    if (target == null
        || target.codePoints().allMatch(Character::isWhitespace)
        || target.equals(self)) return false;
    String p = target.toLowerCase(Locale.ROOT);
    if (p.matches(
        ".*(?:^|\\.)(?:bank|banking|mobilebank|bankmobile|wallet|alipay|payment|paytm|paypal|authenticator|keychain|passwordmanager|permissioncontroller|packageinstaller|systemui|settings|securitycenter)(?:\\..*)?$"))
      return false;
    return !p.equals("android")
        && !p.matches(
            ".*(permissioncontroller|packageinstaller|systemui|\\.settings(?:\\..*)?|keyguard|authenticator|password|wallet|banking|keychain|\\.launcher\\d*|\\.inputmethod\\..*|\\.vending|safecenter|\\.securitycenter)$");
  }

  static boolean fresh(
      String allowed, String visible, String observed, String provided, String live, long age) {
    return !allowed.isEmpty()
        && allowed.equals(visible)
        && observed != null
        && !observed.isEmpty()
        && observed.equals(provided)
        && observed.equals(live)
        && age >= 0
        && age < VIEW_MS;
  }

  static boolean inside(double x, double y, int width, int height) {
    return Double.isFinite(x) && Double.isFinite(y) && x >= 0 && x < width && y >= 0 && y < height;
  }
}
