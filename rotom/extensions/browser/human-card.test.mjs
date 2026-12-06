import assert from "node:assert/strict";
import { test } from "node:test";
import {
	HUMAN_CARD_ARM_DELAY_MS_V1,
	HUMAN_CARD_HOST_ID_V1,
	HUMAN_INTERVENTION_DEFAULT_TIMEOUT_MS_V1,
	HUMAN_INTERVENTION_MAX_TIMEOUT_MS_V1,
	humanCardDecisionV1,
	humanReasonV1,
	humanWaitMsV1,
	installHumanCardExpressionV1,
	installHumanCardV1,
	removeHumanCardExpressionV1,
} from "./chrome-extension/human-card.js";

test("卡片在 closed shadow root 里用纯 DOM 构建，页面无法注入标记", () => {
	const expression = installHumanCardExpressionV1({ reason: "确认支付", origin: "https://shop.test" });
	assert.match(expression, /attachShadow\(\{ mode: "closed" \}\)/u, "必须是 closed shadow root");
	assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|eval\(/u.test(expression), false, "不允许任何标记注入入口");
	assert.match(expression, /textContent = /u);
	assert.equal(expression.includes("document.write"), false);
	// 表达式必须自包含：页面里没有模块作用域可用
	assert.equal(/from "|require\(/u.test(installHumanCardV1.toString()), false);
	assert.equal(/^\s*import\s/mu.test(`(${installHumanCardV1.toString()})({})`), false, "没有模块导入语句");
});

test("伪造点击的四道门都必须出现在注入脚本里", () => {
	const script = installHumanCardV1.toString();
	assert.match(script, /event\.isTrusted !== true/u, "合成事件不算点击");
	assert.match(script, /armed/u, "武装延迟之前的点击不算");
	assert.match(script, /elementFromPoint/u, "必须在实际指针位置命中按钮");
	assert.match(script, /document\.querySelector\(":modal"\)/u, "顶层模态遮住时不接受");
	assert.match(script, /MutationObserver/u, "被页面移除或改造要能发现");
	assert.match(script, /maxRemounts/u, "反复篡改要有上限，不能无限重挂");
	assert.equal(HUMAN_CARD_ARM_DELAY_MS_V1, 500);
});

test("原因文本有界且被清洗，默认文案不暴露空字符串", () => {
	assert.equal(humanReasonV1(undefined).length > 0, true);
	assert.equal(humanReasonV1("  \n\t ").length > 0, true);
	assert.equal(humanReasonV1("a\u0000b\u0007c"), "a b c", "控制字符被替换为空格");
	assert.equal(humanReasonV1("x".repeat(400)).length, 280);
	const expression = installHumanCardExpressionV1({ reason: "x".repeat(400) });
	assert.equal(expression.includes("x".repeat(400)), false, "注入的永远是截断后的文案");
});

test("等待预算被夹紧到可回答的区间", () => {
	assert.equal(humanWaitMsV1(undefined), HUMAN_INTERVENTION_DEFAULT_TIMEOUT_MS_V1);
	assert.equal(humanWaitMsV1(0), 1_000, "0 不能等于立刻超时");
	assert.equal(humanWaitMsV1(10), 1_000);
	assert.equal(humanWaitMsV1(10_000_000), HUMAN_INTERVENTION_MAX_TIMEOUT_MS_V1);
	assert.equal(humanWaitMsV1(30_000), 30_000);
	assert.match(installHumanCardExpressionV1({ waitMs: 10 }), /"waitMs":1000/u);
});

test("页面回报的判定逐字段校验，未知判定直接拒绝", () => {
	assert.deepEqual(humanCardDecisionV1({ decision: "continue", at: 5 }), { decision: "continue", at: 5 });
	assert.deepEqual(humanCardDecisionV1({ decision: "timeout" }), { decision: "timeout" });
	assert.throws(() => humanCardDecisionV1({ decision: "yes" }), /decision invalid/u);
	assert.throws(() => humanCardDecisionV1(null), /decision invalid/u);
	assert.throws(() => humanCardDecisionV1(undefined), /decision invalid/u);
});

test("清理表达式只按 host id 移除，不执行页面提供的选择器", () => {
	const cleanup = removeHumanCardExpressionV1();
	assert.match(cleanup, new RegExp(`"${HUMAN_CARD_HOST_ID_V1}"`, "u"));
	assert.equal(/innerHTML|querySelector/u.test(cleanup), false);
});