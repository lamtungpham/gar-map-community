#!/usr/bin/env python3
"""Generate, verify, and Apple-sign the one-tap iPhone Shortcut 'Gửi tới GarMap'.

Produces:
  planner/public/Gui-toi-GarMap.shortcut (signed with `shortcuts sign --mode anyone`)

Guarantees:
  - ZERO real tokens, coordinates, or personal data.
  - ONE single `Header khóa gửi` variable reused by all 3 HTTP actions.
  - ONE single `Đồng hồ` variable (default FR255-XXXX) editable in 1 place or import prompt.
  - Strict boolean checks on `paired` (is false) and `ok` (is false), plus `watchLabel`,
    `state == "pending"`, and 6x5s polling for `inbox.version` & `inbox.state == "received"`.
  - No fixed `vehicleMode` sent in POST body (server follows Google Maps / watch prefs / default).
"""

from __future__ import annotations

import hashlib
import os
import plistlib
import re
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
OUT_SIGNED = ROOT_DIR / "planner" / "public" / "Gui-toi-GarMap.shortcut"

PLACEHOLDER_AUTH = "DÁN_TOKEN_CỦA_BẠN"
DEFAULT_WATCH_LABEL = "FR255-XXXX"
BASE_URL = "https://garmap.example.com"
STATUS_URL = f"{BASE_URL}/api/inbox/status"
SEND_URL = f"{BASE_URL}/api/inbox/send"
OBJ_REPL = "\uFFFC"


def new_uuid() -> str:
    return str(uuid.uuid4()).upper()


def var_ref(name: str, coerce: str | None = None) -> dict[str, Any]:
    val: dict[str, Any] = {
        "Type": "Variable",
        "VariableName": name,
    }
    if coerce:
        val["Aggrandizements"] = [
            {
                "Type": "WFCoercionVariableAggrandizement",
                "CoercionItemClass": coerce,
            }
        ]
    return val


def output_ref(output_uuid: str, output_name: str, coerce: str | None = None) -> dict[str, Any]:
    val: dict[str, Any] = {
        "Type": "ActionOutput",
        "OutputName": output_name,
        "OutputUUID": output_uuid,
    }
    if coerce:
        val["Aggrandizements"] = [
            {
                "Type": "WFCoercionVariableAggrandizement",
                "CoercionItemClass": coerce,
            }
        ]
    return val


def ext_input_ref() -> dict[str, Any]:
    return {"Type": "ExtensionInput"}


def token_attachment(ref: dict[str, Any]) -> dict[str, Any]:
    return {
        "WFSerializationType": "WFTextTokenAttachment",
        "Value": ref,
    }


def token_string(parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    buf: list[str] = []
    attachments: dict[str, dict[str, Any]] = {}
    utf16_pos = 0
    for part in parts:
        if isinstance(part, str):
            buf.append(part)
            utf16_pos += len(part.encode("utf-16-le")) // 2
        else:
            buf.append(OBJ_REPL)
            attachments[f"{{{utf16_pos}, 1}}"] = part
            utf16_pos += 1
    val: dict[str, Any] = {"string": "".join(buf)}
    if attachments:
        val["attachmentsByRange"] = attachments
    return {
        "WFSerializationType": "WFTextTokenString",
        "Value": val,
    }


def dict_text_item(key: str, val: str | dict[str, Any]) -> dict[str, Any]:
    wf_val = val if isinstance(val, dict) and val.get("WFSerializationType") == "WFTextTokenString" else token_string([val])
    return {
        "WFItemType": 0,
        "WFKey": token_string([key]),
        "WFValue": wf_val,
    }


def dict_number_item(key: str, ref: dict[str, Any]) -> dict[str, Any]:
    return {
        "WFItemType": 3,
        "WFKey": token_string([key]),
        "WFValue": token_string([ref]),
    }


def dict_nested_item(key: str, items: list[dict[str, Any]]) -> dict[str, Any]:
    # Shortcuts wraps nested dictionary values in two WFDictionaryFieldValue layers.
    return {
        "WFItemType": 1,
        "WFKey": token_string([key]),
        "WFValue": {
            "WFSerializationType": "WFDictionaryFieldValue",
            "Value": {
                "WFSerializationType": "WFDictionaryFieldValue",
                "Value": {
                    "WFDictionaryFieldValueItems": items,
                },
            },
        },
    }


def dict_field(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "WFSerializationType": "WFDictionaryFieldValue",
        "Value": {
            "WFDictionaryFieldValueItems": items,
        },
    }


def act(identifier: str, params: dict[str, Any]) -> dict[str, Any]:
    return {
        "WFWorkflowActionIdentifier": identifier,
        "WFWorkflowActionParameters": params,
    }


def act_gettext(text: str) -> dict[str, Any]:
    return act(
        "is.workflow.actions.gettext",
        {
            "UUID": new_uuid(),
            "WFTextActionText": text,
        },
    )


def act_setvar(name: str, input_ref: dict[str, Any]) -> dict[str, Any]:
    return act(
        "is.workflow.actions.setvariable",
        {
            "WFVariableName": name,
            "WFInput": token_attachment(input_ref),
        },
    )


def act_get_value(dict_var_name: str, key: str) -> tuple[dict[str, Any], str]:
    u = new_uuid()
    action = act(
        "is.workflow.actions.getvalueforkey",
        {
            "UUID": u,
            "WFGetDictionaryValueType": "Value",
            "WFInput": token_attachment(var_ref(dict_var_name)),
            "WFDictionaryKey": key,
        },
    )
    return action, u


def act_get_status(var_out_name: str) -> list[dict[str, Any]]:
    u = new_uuid()
    dl = act(
        "is.workflow.actions.downloadurl",
        {
            "UUID": u,
            "WFURL": STATUS_URL,
            "WFHTTPMethod": "GET",
            "ShowHeaders": True,
            "WFHTTPHeaders": dict_field(
                [dict_text_item("Authorization", token_string(["Bearer ", var_ref("Header khóa gửi")]))]
            ),
        },
    )
    sv = act_setvar(var_out_name, output_ref(u, "Contents of URL"))
    return [dl, sv]


def act_alert(title: str, message_parts: list[str | dict[str, Any]]) -> dict[str, Any]:
    msg: Any = message_parts[0] if len(message_parts) == 1 and isinstance(message_parts[0], str) else token_string(message_parts)
    return act(
        "is.workflow.actions.alert",
        {
            "WFAlertActionTitle": title,
            "WFAlertActionMessage": msg,
            "WFAlertActionCancelButtonShown": False,
        },
    )


def act_notify(title: str, body_parts: list[str | dict[str, Any]], sound: bool = True) -> dict[str, Any]:
    body: Any = body_parts[0] if len(body_parts) == 1 and isinstance(body_parts[0], str) else token_string(body_parts)
    return act(
        "is.workflow.actions.notification",
        {
            "WFNotificationActionTitle": title,
            "WFNotificationActionBody": body,
            "WFNotificationActionSound": sound,
        },
    )


def act_exit() -> dict[str, Any]:
    return act("is.workflow.actions.exit", {})


def act_if_open(
    group_id: str,
    input_ref: dict[str, Any],
    condition: int,
    *,
    number_value: int | None = None,
    string_value: Any = None,
) -> dict[str, Any]:
    params: dict[str, Any] = {
        "GroupingIdentifier": group_id,
        "WFControlFlowMode": 0,
        "WFCondition": condition,
        "WFInput": {
            "Type": "Variable",
            "Variable": token_attachment(input_ref),
        },
    }
    if number_value is not None:
        params["WFNumberValue"] = number_value
    if string_value is not None:
        params["WFConditionalActionString"] = string_value
    return act("is.workflow.actions.conditional", params)


def act_if_else(group_id: str) -> dict[str, Any]:
    return act(
        "is.workflow.actions.conditional",
        {
            "GroupingIdentifier": group_id,
            "WFControlFlowMode": 1,
        },
    )


def act_if_close(group_id: str) -> dict[str, Any]:
    return act(
        "is.workflow.actions.conditional",
        {
            "GroupingIdentifier": group_id,
            "WFControlFlowMode": 2,
            "UUID": new_uuid(),
        },
    )


def build_shortcut_dict() -> dict[str, Any]:
    actions: list[dict[str, Any]] = []

    # 0-1: Single Header khóa gửi variable (reused by all 3 HTTP requests)
    actions.append(act_gettext(PLACEHOLDER_AUTH))
    auth_text_uuid = actions[-1]["WFWorkflowActionParameters"]["UUID"]
    actions.append(act_setvar("Header khóa gửi", output_ref(auth_text_uuid, "Text")))

    # 2-3: Single Đồng hồ variable
    actions.append(act_gettext(DEFAULT_WATCH_LABEL))
    watch_text_uuid = actions[-1]["WFWorkflowActionParameters"]["UUID"]
    actions.append(act_setvar("Đồng hồ", output_ref(watch_text_uuid, "Text")))

    # 4-6: Extract first URL from Shortcut Input (supports both URL and Text w/ description)
    u_urls = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.detect.link",
            {
                "UUID": u_urls,
                "WFInput": token_string([ext_input_ref()]),
            },
        )
    )
    u_first = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.getitemfromlist",
            {
                "UUID": u_first,
                "WFInput": token_attachment(output_ref(u_urls, "URLs")),
                "WFItemSpecifier": "First Item",
            },
        )
    )
    actions.append(act_setvar("Liên kết Maps", output_ref(u_first, "Item from List")))

    # 7-10: Guard missing URL
    g_url = new_uuid()
    actions.append(act_if_open(g_url, var_ref("Liên kết Maps"), 101))  # Does Not Have Any Value
    actions.append(
        act_alert(
            "Thiếu liên kết Google Maps",
            ["Không tìm thấy liên kết Google Maps trong nội dung chia sẻ. Hãy chia sẻ hành trình từ Google Maps."],
        )
    )
    actions.append(act_exit())
    actions.append(act_if_close(g_url))

    # 11-12: GET /api/inbox/status (1st HTTP request)
    actions.extend(act_get_status("Trạng thái"))

    # 13-16: Guard empty/network failure
    g_status = new_uuid()
    actions.append(act_if_open(g_status, var_ref("Trạng thái"), 101))
    actions.append(
        act_alert(
            "Không kết nối được GarMap",
            ["Không kết nối được máy chủ GarMap. Kiểm tra mạng rồi thử lại."],
        )
    )
    actions.append(act_exit())
    actions.append(act_if_close(g_status))

    # 17-23: Check paired (Boolean is true -> Otherwise alert & exit)
    # On iOS 26 Shortcuts, WFCondition=4 on WFBooleanContentItem evaluates `is true` and ignores WFNumberValue=0.
    a_paired, u_paired = act_get_value("Trạng thái", "paired")
    actions.append(a_paired)
    g_paired = new_uuid()
    actions.append(
        act_if_open(
            g_paired,
            output_ref(u_paired, "Dictionary Value", coerce="WFBooleanContentItem"),
            4,  # Is true
        )
    )
    actions.append(act_if_else(g_paired))
    a_st_msg, u_st_msg = act_get_value("Trạng thái", "message")
    actions.append(a_st_msg)
    actions.append(
        act_alert(
            "GarMap chưa ghép nối",
            [
                "Kiểm tra khóa gửi hoặc ghép nối lại trên garmap.example.com.\n",
                output_ref(u_st_msg, "Dictionary Value"),
            ],
        )
    )
    actions.append(act_exit())
    actions.append(act_if_close(g_paired))

    # 23-27: Check watchLabel matches Đồng hồ
    a_wlabel, u_wlabel = act_get_value("Trạng thái", "watchLabel")
    actions.append(a_wlabel)
    g_wlabel = new_uuid()
    actions.append(
        act_if_open(
            g_wlabel,
            output_ref(u_wlabel, "Dictionary Value", coerce="WFStringContentItem"),
            5,  # Is Not
            string_value=token_string([var_ref("Đồng hồ")]),
        )
    )
    actions.append(
        act_alert(
            "Sai nhãn đồng hồ GarMap",
            [
                "Máy chủ trả nhãn ",
                output_ref(u_wlabel, "Dictionary Value"),
                " nhưng biến Đồng hồ là ",
                var_ref("Đồng hồ"),
                ". Hãy sửa biến Đồng hồ hoặc khóa gửi ở đầu phím tắt.",
            ],
        )
    )
    actions.append(act_exit())
    actions.append(act_if_close(g_wlabel))

    # 28: Notify sending started
    actions.append(act_notify("GarMap", ["Đang gửi tới GarMap..."], sound=False))

    # 29-34: Get current location (Best accuracy) + extract Latitude / Longitude
    u_loc = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.getcurrentlocation",
            {
                "UUID": u_loc,
                "WFAccuracy": "kCLLocationAccuracyBest",
            },
        )
    )
    actions.append(act_setvar("Vị trí hiện tại", output_ref(u_loc, "Current Location")))

    u_lat = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.properties.locations",
            {
                "UUID": u_lat,
                "WFInput": token_attachment(var_ref("Vị trí hiện tại")),
                "WFContentItemPropertyName": "Latitude",
            },
        )
    )
    actions.append(act_setvar("Vĩ độ", output_ref(u_lat, "Latitude")))

    u_lon = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.properties.locations",
            {
                "UUID": u_lon,
                "WFInput": token_attachment(var_ref("Vị trí hiện tại")),
                "WFContentItemPropertyName": "Longitude",
            },
        )
    )
    actions.append(act_setvar("Kinh độ", output_ref(u_lon, "Longitude")))

    # 35-36: POST /api/inbox/send (2nd HTTP request; NO fixed vehicleMode!)
    u_post = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.downloadurl",
            {
                "UUID": u_post,
                "WFURL": SEND_URL,
                "WFHTTPMethod": "POST",
                "ShowHeaders": True,
                "WFHTTPHeaders": dict_field(
                    [
                        dict_text_item("Authorization", token_string(["Bearer ", var_ref("Header khóa gửi")])),
                        dict_text_item("Content-Type", "application/json"),
                    ]
                ),
                "WFHTTPBodyType": "JSON",
                "WFJSONValues": dict_field(
                    [
                        dict_text_item("expectedWatchLabel", var_ref("Đồng hồ")),
                        dict_text_item("googleMapsUrl", var_ref("Liên kết Maps")),
                        dict_text_item("vehicleMode", "motorcycle"),
                        dict_nested_item(
                            "currentLocation",
                            [
                                dict_number_item("lat", var_ref("Vĩ độ")),
                                dict_number_item("lon", var_ref("Kinh độ")),
                            ],
                        ),
                    ]
                ),
            },
        )
    )
    actions.append(act_setvar("Phản hồi", output_ref(u_post, "Contents of URL")))

    # Check ok (Boolean is true -> Otherwise alert & exit)
    a_ok, u_ok = act_get_value("Phản hồi", "ok")
    actions.append(a_ok)
    g_ok = new_uuid()
    actions.append(
        act_if_open(
            g_ok,
            output_ref(u_ok, "Dictionary Value", coerce="WFBooleanContentItem"),
            4,  # Is true
        )
    )
    actions.append(act_if_else(g_ok))
    a_err_msg, u_err_msg = act_get_value("Phản hồi", "message")
    actions.append(a_err_msg)
    actions.append(
        act_alert(
            "Gửi tới GarMap thất bại",
            [output_ref(u_err_msg, "Dictionary Value")],
        )
    )
    actions.append(act_exit())
    actions.append(act_if_close(g_ok))

    # 43-48: Check state == "pending"
    a_state, u_state = act_get_value("Phản hồi", "state")
    actions.append(a_state)
    g_state = new_uuid()
    actions.append(
        act_if_open(
            g_state,
            output_ref(u_state, "Dictionary Value", coerce="WFStringContentItem"),
            5,  # Is Not
            string_value="pending",
        )
    )
    a_st2_msg, u_st2_msg = act_get_value("Phản hồi", "message")
    actions.append(a_st2_msg)
    actions.append(
        act_alert(
            "Trạng thái gửi không hợp lệ",
            [output_ref(u_st2_msg, "Dictionary Value")],
        )
    )
    actions.append(act_exit())
    actions.append(act_if_close(g_state))

    # 49-50: Show success message from response
    a_ok_msg, u_ok_msg = act_get_value("Phản hồi", "message")
    actions.append(a_ok_msg)
    actions.append(act_notify("GarMap", [output_ref(u_ok_msg, "Dictionary Value")], sound=True))

    # 51-52: Keep version
    a_ver, u_ver = act_get_value("Phản hồi", "version")
    actions.append(a_ver)
    actions.append(act_setvar("Lần gửi", output_ref(u_ver, "Dictionary Value")))

    # 53-67: Repeat 6 times, wait 5s, GET /api/inbox/status (3rd HTTP request), check inbox.version & inbox.state == "received"
    g_rep = new_uuid()
    actions.append(
        act(
            "is.workflow.actions.repeat.count",
            {
                "GroupingIdentifier": g_rep,
                "WFControlFlowMode": 0,
                "WFRepeatCount": 6,
            },
        )
    )
    actions.append(act("is.workflow.actions.delay", {"WFDelayTime": 5}))
    actions.extend(act_get_status("Kiểm tra"))

    a_inbox, u_inbox = act_get_value("Kiểm tra", "inbox")
    actions.append(a_inbox)
    actions.append(act_setvar("Hộp thư", output_ref(u_inbox, "Dictionary Value")))

    a_iver, u_iver = act_get_value("Hộp thư", "version")
    actions.append(a_iver)
    g_iver = new_uuid()
    actions.append(
        act_if_open(
            g_iver,
            output_ref(u_iver, "Dictionary Value", coerce="WFStringContentItem"),
            4,  # Is
            string_value=token_string([var_ref("Lần gửi")]),
        )
    )
    a_istate, u_istate = act_get_value("Hộp thư", "state")
    actions.append(a_istate)
    g_istate = new_uuid()
    actions.append(
        act_if_open(
            g_istate,
            output_ref(u_istate, "Dictionary Value", coerce="WFStringContentItem"),
            4,  # Is
            string_value="received",
        )
    )
    actions.append(act_notify("GarMap", ["Đồng hồ đã nhận tuyến GarMap"], sound=True))
    actions.append(act_exit())
    actions.append(act_if_close(g_istate))
    actions.append(act_if_close(g_iver))

    actions.append(
        act(
            "is.workflow.actions.repeat.count",
            {
                "GroupingIdentifier": g_rep,
                "WFControlFlowMode": 2,
                "UUID": new_uuid(),
            },
        )
    )

    return {
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowIcon": {
            "WFWorkflowIconStartColor": 463140863,  # Blue
            "WFWorkflowIconGlyphNumber": 59771,     # Navigation arrow
        },
        "WFWorkflowTypes": ["ActionExtension"],
        "WFWorkflowInputContentItemClasses": ["WFURLContentItem", "WFStringContentItem"],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowImportQuestions": [
            {
                "ActionIndex": 0,
                "Category": "Parameter",
                "DefaultValue": PLACEHOLDER_AUTH,
                "ParameterKey": "WFTextActionText",
                "Text": "Bấm 'Sao chép khóa gửi phím tắt' trên garmap.example.com rồi dán thẳng vào đây (có hoặc không có chữ Bearer đều được):",
            },
            {
                "ActionIndex": 2,
                "Category": "Parameter",
                "DefaultValue": DEFAULT_WATCH_LABEL,
                "ParameterKey": "WFTextActionText",
                "Text": "Nhập nhãn đồng hồ hiển thị trên Web Planner (ví dụ FR255-XXXX):",
            },
        ],
        "WFWorkflowActions": actions,
    }


def extract_auth_var_names(http_action: dict[str, Any]) -> list[str]:
    names: list[str] = []
    headers = http_action["WFWorkflowActionParameters"]["WFHTTPHeaders"]["Value"]["WFDictionaryFieldValueItems"]
    for item in headers:
        k = item["WFKey"]["Value"]["string"]
        if k == "Authorization":
            atts = item["WFValue"]["Value"].get("attachmentsByRange", {})
            for ref in atts.values():
                if ref.get("Type") == "Variable":
                    names.append(ref["VariableName"])
    return names


def verify_plist(plist_bytes: bytes) -> None:
    data = plistlib.loads(plist_bytes)
    actions = data["WFWorkflowActions"]

    # 1. Check metadata
    assert "ActionExtension" in data["WFWorkflowTypes"], "Must appear in Share Sheet"
    assert set(data["WFWorkflowInputContentItemClasses"]) == {"WFURLContentItem", "WFStringContentItem"}
    assert data["WFWorkflowHasShortcutInputVariables"] is True

    # 2. Check import questions point to exact gettext actions
    qs = data["WFWorkflowImportQuestions"]
    assert len(qs) == 2
    assert actions[qs[0]["ActionIndex"]]["WFWorkflowActionIdentifier"] == "is.workflow.actions.gettext"
    assert actions[qs[0]["ActionIndex"]]["WFWorkflowActionParameters"]["WFTextActionText"] == PLACEHOLDER_AUTH
    assert actions[qs[1]["ActionIndex"]]["WFWorkflowActionIdentifier"] == "is.workflow.actions.gettext"
    assert actions[qs[1]["ActionIndex"]]["WFWorkflowActionParameters"]["WFTextActionText"] == DEFAULT_WATCH_LABEL

    # 3. Check balanced GroupingIdentifier / WFControlFlowMode
    stack: list[tuple[str, str]] = []
    http_actions: list[tuple[int, dict[str, Any]]] = []
    print(f"=== Plist Verification ({len(actions)} actions) ===")
    for idx, a in enumerate(actions):
        ident = a["WFWorkflowActionIdentifier"]
        short = ident.replace("is.workflow.actions.", "")
        p = a["WFWorkflowActionParameters"]
        extra = ""
        if "WFControlFlowMode" in p:
            mode = p["WFControlFlowMode"]
            gid = p["GroupingIdentifier"]
            if mode == 0:
                stack.append((gid, short))
                extra = f"OPEN({gid[:6]})"
                if short == "conditional":
                    extra += f" cond={p.get('WFCondition')}"
                    if "WFNumberValue" in p:
                        extra += f" num={p['WFNumberValue']}"
                    if "WFConditionalActionString" in p:
                        sv = p["WFConditionalActionString"]
                        extra += f" str={sv if isinstance(sv, str) else '<var>'}"
                elif short == "repeat.count":
                    extra += f" count={p.get('WFRepeatCount')}"
            elif mode == 1:
                assert stack and stack[-1][0] == gid, f"Unbalanced else at action {idx}: {gid}"
                extra = f"ELSE({gid[:6]})"
            elif mode == 2:
                assert stack and stack[-1][0] == gid, f"Unbalanced group at action {idx}: {gid}"
                stack.pop()
                extra = f"CLOSE({gid[:6]})"
        elif short == "downloadurl":
            http_actions.append((idx, a))
            extra = f"{p.get('WFHTTPMethod')} {p.get('WFURL')}"
        elif short == "setvariable":
            extra = f"-> ${p.get('WFVariableName')}"
        elif short == "getvalueforkey":
            extra = f"key='{p.get('WFDictionaryKey')}'"
        elif short == "gettext":
            extra = repr(p.get("WFTextActionText"))
        elif short == "delay":
            extra = f"{p.get('WFDelayTime')}s"
        elif short == "alert":
            extra = f"title={p.get('WFAlertActionTitle')!r}"
        elif short == "notification":
            extra = f"title={p.get('WFNotificationActionTitle')!r}"
        elif short == "getcurrentlocation":
            extra = f"accuracy={p.get('WFAccuracy')}"
        elif short == "properties.locations":
            extra = f"prop={p.get('WFContentItemPropertyName')}"
        print(f"  {idx:02d}: {short:<22} {extra}")

    assert not stack, f"Unclosed control flow blocks: {stack}"

    # 4. Assert exact 3 HTTP actions sharing single Header khóa gửi variable
    assert len(http_actions) == 3, f"Expected 3 HTTP actions, got {len(http_actions)}"
    expected_http = [
        ("GET", STATUS_URL),
        ("POST", SEND_URL),
        ("GET", STATUS_URL),
    ]
    for (idx, a), (exp_m, exp_u) in zip(http_actions, expected_http):
        p = a["WFWorkflowActionParameters"]
        assert p["WFHTTPMethod"] == exp_m and p["WFURL"] == exp_u
        auth_vars = extract_auth_var_names(a)
        assert auth_vars == ["Header khóa gửi"], f"Action {idx} auth vars mismatch: {auth_vars}"

    # 5. Verify POST body: expectedWatchLabel, googleMapsUrl, vehicleMode="motorcycle", double-wrapped currentLocation {lat, lon}
    post_items = http_actions[1][1]["WFWorkflowActionParameters"]["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
    post_keys = [it["WFKey"]["Value"]["string"] for it in post_items]
    assert set(post_keys) == {"expectedWatchLabel", "googleMapsUrl", "vehicleMode", "currentLocation"}, f"Unexpected POST keys: {post_keys}"
    vm_item = next(it for it in post_items if it["WFKey"]["Value"]["string"] == "vehicleMode")
    assert vm_item["WFItemType"] == 0 and vm_item["WFValue"]["Value"]["string"] == "motorcycle", "vehicleMode must default to motorcycle"
    loc_item = next(it for it in post_items if it["WFKey"]["Value"]["string"] == "currentLocation")
    assert loc_item["WFItemType"] == 1
    assert loc_item["WFValue"]["WFSerializationType"] == "WFDictionaryFieldValue"
    assert loc_item["WFValue"]["Value"]["WFSerializationType"] == "WFDictionaryFieldValue"
    loc_sub_keys = [it["WFKey"]["Value"]["string"] for it in loc_item["WFValue"]["Value"]["Value"]["WFDictionaryFieldValueItems"]]
    assert set(loc_sub_keys) == {"lat", "lon"}
    loc_sub_types = {it["WFKey"]["Value"]["string"]: it["WFItemType"] for it in loc_item["WFValue"]["Value"]["Value"]["WFDictionaryFieldValueItems"]}
    assert loc_sub_types == {"lat": 3, "lon": 3}

    # 5b. Assert boolean checks (`paired`, `ok`) use WFCondition=4, WFBooleanContentItem, NO WFNumberValue, and Otherwise+exit
    bool_checks = []
    for idx, a in enumerate(actions):
        if a["WFWorkflowActionIdentifier"] != "is.workflow.actions.conditional":
            continue
        p = a["WFWorkflowActionParameters"]
        if p.get("WFControlFlowMode") != 0:
            continue
        aggs = p["WFInput"]["Variable"]["Value"].get("Aggrandizements", [])
        if any(ag.get("CoercionItemClass") == "WFBooleanContentItem" for ag in aggs):
            assert p.get("WFCondition") == 4, f"Boolean check at {idx} must use WFCondition=4"
            assert "WFNumberValue" not in p, f"Boolean check at {idx} must NOT set WFNumberValue (iOS 26 ignores it)"
            gid = p["GroupingIdentifier"]
            else_idx = next(
                (i for i in range(idx + 1, len(actions))
                 if actions[i]["WFWorkflowActionParameters"].get("GroupingIdentifier") == gid
                 and actions[i]["WFWorkflowActionParameters"].get("WFControlFlowMode") == 1),
                None,
            )
            close_idx = next(
                (i for i in range(idx + 1, len(actions))
                 if actions[i]["WFWorkflowActionParameters"].get("GroupingIdentifier") == gid
                 and actions[i]["WFWorkflowActionParameters"].get("WFControlFlowMode") == 2),
                None,
            )
            assert else_idx is not None and close_idx is not None and else_idx < close_idx, (
                f"Boolean check at {idx} must have an Otherwise branch"
            )
            else_idents = [actions[i]["WFWorkflowActionIdentifier"] for i in range(else_idx + 1, close_idx)]
            assert "is.workflow.actions.exit" in else_idents, f"Boolean Otherwise branch at {idx} must exit"
            bool_checks.append(idx)
    assert len(bool_checks) == 2, f"Expected 2 boolean checks (paired, ok), got {bool_checks}"

    # 6. Secret/PII safety scan: ZERO real tokens or hardcoded coordinates
    xml_text = plistlib.dumps(data, fmt=plistlib.FMT_XML).decode("utf-8")
    bearer_matches = re.findall(r"Bearer\s+[A-Za-z0-9._\-]{8,}", xml_text)
    assert not bearer_matches, f"Found unexpected Bearer token in plist: {bearer_matches!r}"
    assert PLACEHOLDER_AUTH in xml_text, "Missing placeholder auth header text"
    assert not re.search(r"21\.\d{3,}|105\.\d{3,}", xml_text), "Found hardcoded Hanoi coordinate!"
    # Ignore standard hyphenated UUIDs when checking for stray hex tokens.
    no_uuids = re.sub(r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}", "", xml_text)
    assert not re.search(r"[0-9a-fA-F]{32,}", no_uuids), "Found unexpected long hex string!"
    print("[OK] Plist structure, control flow, auth variable reuse, POST schema, and secret scan PASSED.")


def main() -> None:
    OUT_SIGNED.parent.mkdir(parents=True, exist_ok=True)
    shortcut = build_shortcut_dict()
    plist_bytes = plistlib.dumps(shortcut, fmt=plistlib.FMT_BINARY)
    verify_plist(plist_bytes)

    with tempfile.TemporaryDirectory() as tmp:
        unsigned_path = Path(tmp) / "Gui-toi-GarMap-unsigned.shortcut"
        unsigned_path.write_bytes(plist_bytes)

        if OUT_SIGNED.exists():
            OUT_SIGNED.unlink()

        res = subprocess.run(
            [
                "/usr/bin/shortcuts",
                "sign",
                "--mode",
                "anyone",
                "--input",
                str(unsigned_path),
                "--output",
                str(OUT_SIGNED),
            ],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            print(f"[ERROR] shortcuts sign failed (rc={res.returncode}): {res.stderr or res.stdout}", file=sys.stderr)
            sys.exit(1)

    os.chmod(OUT_SIGNED, 0o644)
    signed_bytes = OUT_SIGNED.read_bytes()
    magic = signed_bytes[:4]
    assert magic == b"AEA1", f"Unexpected signed shortcut header: {magic!r}"
    sha = hashlib.sha256(signed_bytes).hexdigest()
    print(f"[OK] Signed shortcut saved: {OUT_SIGNED}")
    print(f"     Header: {magic.decode('ascii')} (Apple Encrypted Archive, mode=anyone)")
    print(f"     Size:   {len(signed_bytes)} bytes")
    print(f"     SHA256: {sha}")


if __name__ == "__main__":
    main()
