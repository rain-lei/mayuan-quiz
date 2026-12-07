import json
import os
import re
from pathlib import Path
from exam_2026_additions import EXISTING_2026_IDS, NEW_2026_QUESTIONS
from review_pdf_additions import EXISTING_REVIEW_PDF_IDS, NEW_REVIEW_PDF_QUESTIONS
from xyh_additions import NEW_XYH_QUESTIONS

OUTPUT_DIR = Path(__file__).resolve().parent
SOURCE_MD = Path(os.environ.get("MAYUAN_SOURCE_MD", str(OUTPUT_DIR / "马原统一题库_去重版.md")))
OUTPUT_JS = OUTPUT_DIR / "questions.js"
OUTPUT_JSON = OUTPUT_DIR / "questions.json"
OUTPUT_CLEAN_MD = OUTPUT_DIR / "马原统一题库_校订去重版.md"
ENRICHMENT_JSON = OUTPUT_DIR / "textbook_enrichment.json"


def clean_text(s: str) -> str:
    lines = s.splitlines()
    cleaned_lines = []
    for line in lines:
        line = re.sub(r"\\$", "", line.rstrip())
        cleaned_lines.append(line.strip())
    result = ""
    for line in cleaned_lines:
        if not line:
            continue
        if not result:
            result = line
        else:
            if re.search(r"[A-Za-z0-9]$", result) and re.match(r"^[A-Za-z0-9]", line):
                result += " " + line
            else:
                result += line
    return result.strip()


def split_sections(md_text: str):
    sections = {}
    current = None
    buf = []
    for line in md_text.splitlines():
        m = re.match(r"^##\s+(.+)$", line)
        if m:
            if current is not None:
                sections[current] = "\n".join(buf)
            current = m.group(1).strip()
            buf = []
        elif current is not None:
            buf.append(line)
    if current is not None:
        sections[current] = "\n".join(buf)
    return sections


def split_items(section_text: str):
    r"""Split a section into numbered items starting with ^(\d+)\.\s+"""
    items = []
    cur_num = None
    cur_lines = []
    for line in section_text.splitlines():
        m = re.match(r"^(\d+)\.\s+(.*)$", line)
        if m:
            if cur_num is not None:
                items.append((int(cur_num), "\n".join(cur_lines)))
            cur_num = m.group(1)
            cur_lines = [m.group(2)]
        else:
            if cur_num is not None:
                cur_lines.append(line)
    if cur_num is not None:
        items.append((int(cur_num), "\n".join(cur_lines)))
    return items


def parse_choice_item(num: int, raw: str, section_type: str):
    lines = raw.splitlines()
    stem_lines = []
    options = []
    answer_lines = []
    explain_lines = []
    extra_lines = []

    mode = "stem"
    cur_opt = None

    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue

        if re.match(r"^补充来源[：:]", stripped):
            mode = "extra"
            extra_lines.append(re.sub(r"^补充来源[：:]\s*", "", stripped))
            continue
        if mode == "extra":
            extra_lines.append(stripped)
            continue
        if re.match(r"^解析[：:]", stripped):
            mode = "explain"
            explain_lines.append(re.sub(r"^解析[：:]\s*", "", stripped))
            continue
        if re.match(r"^答案[：:]", stripped):
            mode = "answer"
            answer_lines.append(re.sub(r"^答案[：:]\s*", "", stripped))
            continue

        m_opt = re.match(r"^([A-F])[\.．、]\s*(.*)$", stripped)
        if m_opt and mode in ("stem", "option"):
            mode = "option"
            cur_opt = {"key": m_opt.group(1), "lines": [m_opt.group(2)]}
            options.append(cur_opt)
            continue

        if mode == "stem":
            stem_lines.append(stripped)
        elif mode == "option" and cur_opt is not None:
            cur_opt["lines"].append(stripped)
        elif mode == "answer":
            answer_lines.append(stripped)
        elif mode == "explain":
            explain_lines.append(stripped)

    stem_raw = clean_text("\n".join(stem_lines))
    parsed_options = [
        {"key": opt["key"], "text": clean_text("\n".join(opt["lines"]))}
        for opt in options
    ]
    answer_note = clean_text("\n".join(answer_lines))
    explanation = clean_text("\n".join(explain_lines))
    extra = clean_text("\n".join(extra_lines))

    answers = []
    accepted_sets = None
    stem_clean = stem_raw

    paren_pattern = re.compile(r"[（(]\s*([A-Fa-f](?:[\s,，、]*[A-Fa-f])*)\s*[）)]")
    matches = list(paren_pattern.finditer(stem_raw))
    if matches:
        m = matches[-1]
        letters = re.findall(r"[A-Fa-f]", m.group(1).upper())
        opt_keys = {o["key"] for o in parsed_options}
        if letters and (not opt_keys or all(l in opt_keys for l in letters)):
            answers = sorted(set(letters))
            stem_clean = stem_raw[:m.start()] + "（  ）" + stem_raw[m.end():]

    if not answers and answer_note:
        if "ABCDE" in answer_note and "选AB" in answer_note:
            answers = ["A", "B", "C", "D", "E"]
            accepted_sets = [["A", "B", "C", "D", "E"], ["A", "B"]]
        else:
            first_clause = re.split(r"[；。，,]", answer_note)[0]
            m_ans = re.search(
                r"(?:选|参考|答案[为是]?|^)\s*([A-F](?:[、\s]*[A-F])*)",
                first_clause,
            )
            if m_ans:
                letters = re.findall(r"[A-F]", m_ans.group(1))
                answers = sorted(set(letters))

    full_explanation_parts = []
    if explanation:
        full_explanation_parts.append(explanation)
    if answer_note:
        full_explanation_parts.append(answer_note)
    full_explanation = "\n".join(full_explanation_parts).strip()

    needs_review = any(
        kw in (stem_raw + answer_note + full_explanation + " ".join(o["text"] for o in parsed_options))
        for kw in ("待核对", "缺失", "不完整", "冲突", "表述不严谨", "题干表述不准确")
    )

    return {
        "id": f"{section_type}-{num}",
        "section": section_type,
        "number": num,
        "stem": stem_clean,
        "options": parsed_options,
        "answers": answers,
        "acceptedSets": accepted_sets,
        "multiSelect": section_type == "multiple" or len(answers) > 1,
        "multiInSingle": section_type == "single" and len(answers) > 1,
        "explanation": full_explanation,
        "extra": extra,
        "needsReview": needs_review,
    }


def parse_judge_item(num: int, raw: str):
    lines = raw.splitlines()
    stem_lines = []
    answer_lines = []
    explain_lines = []
    extra_lines = []

    mode = "stem"
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        if re.match(r"^补充来源[：:]", stripped):
            mode = "extra"
            extra_lines.append(re.sub(r"^补充来源[：:]\s*", "", stripped))
            continue
        if mode == "extra":
            extra_lines.append(stripped)
            continue
        if re.match(r"^解析[：:]", stripped):
            mode = "explain"
            explain_lines.append(re.sub(r"^解析[：:]\s*", "", stripped))
            continue
        if re.match(r"^答案[：:]", stripped):
            mode = "answer"
            answer_lines.append(re.sub(r"^答案[：:]\s*", "", stripped))
            continue

        if mode == "stem":
            stem_lines.append(stripped)
        elif mode == "answer":
            answer_lines.append(stripped)
        elif mode == "explain":
            explain_lines.append(stripped)

    stem_raw = clean_text("\n".join(stem_lines))
    stem_raw = re.sub(r"^判断[：:]\s*", "", stem_raw)
    answer_note = clean_text("\n".join(answer_lines))
    explanation = clean_text("\n".join(explain_lines))
    extra = clean_text("\n".join(extra_lines))

    answer = None
    stem_clean = stem_raw

    m_paren = re.search(r"[（(]\s*(正确|错误|对|错|√|×|T|F)\s*[）)]\s*$", stem_raw)
    if m_paren:
        val = m_paren.group(1)
        answer = val in ("正确", "对", "√", "T")
        stem_clean = stem_raw[:m_paren.start()].strip()

    if answer is None and answer_note:
        if re.match(r"^(?:正确|对|√)", answer_note) or "应判正确" in answer_note:
            answer = True
        elif re.match(r"^(?:错误|错|×)", answer_note) or "应判错误" in answer_note:
            answer = False
        elif "表述不严谨" in answer_note or "表述不准确" in answer_note:
            answer = False

    exp_clean = re.sub(r"^(正确|错误)\s+", "", explanation)
    parts = []
    if exp_clean:
        parts.append(exp_clean)
    if answer_note:
        parts.append(answer_note)
    full_explanation = "\n".join(parts).strip()

    needs_review = any(
        kw in (stem_raw + answer_note + full_explanation)
        for kw in ("待核对", "不完整", "表述不严谨", "题干表述不准确", "冲突")
    )

    return {
        "id": f"judge-{num}",
        "section": "judge",
        "number": num,
        "stem": stem_clean,
        "answer": answer,
        "explanation": full_explanation,
        "extra": extra,
        "needsReview": needs_review,
    }


def parse_short_item(num: int, raw: str):
    lines = raw.splitlines()
    stem_lines = []
    answer_lines = []
    extra_lines = []

    mode = "stem"
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        if re.match(r"^补充来源[：:]", stripped):
            mode = "extra"
            extra_lines.append(re.sub(r"^补充来源[：:]\s*", "", stripped))
            continue
        if mode == "extra":
            extra_lines.append(stripped)
            continue
        if re.match(r"^答案[：:]", stripped):
            mode = "answer"
            answer_lines.append(re.sub(r"^答案[：:]\s*", "", stripped))
            continue

        if mode == "stem":
            stem_lines.append(stripped)
        elif mode == "answer":
            answer_lines.append(stripped)

    stem_clean = clean_text("\n".join(stem_lines))
    answer_text = clean_text("\n".join(answer_lines))
    extra = clean_text("\n".join(extra_lines))

    if extra and answer_text and answer_text in extra and stem_clean in extra:
        extra = ""

    needs_review = any(
        kw in (stem_clean + answer_text)
        for kw in ("待核对", "不完整", "冲突")
    )

    return {
        "id": f"short-{num}",
        "section": "short",
        "number": num,
        "stem": stem_clean,
        "answerText": answer_text,
        "extra": extra,
        "needsReview": needs_review,
    }


def set_opt(q, key, new_text):
    for o in q["options"]:
        if o["key"] == key:
            o["text"] = new_text
            return


def append_note(q, note):
    cur = (q.get("explanation") or "").strip()
    if note in cur:
        return
    q["explanation"] = f"{cur}\n{note}".strip() if cur else note


def curate_questions(all_questions):
    """Apply all 2023-textbook-verified fixes, typo corrections, notes, and deduplication."""
    by_id = {q["id"]: q for q in all_questions}

    # --- 1. Deduplication drops (verified exact/corrupted duplicates) ---
    drop_ids = {
        # 单选重复/残缺
        "single-182",  # 重复 single-174 且 C/D 缺失
        # 多选错误/重复
        "multiple-114",  # 错选“社会主义国际”且含错别字，保留史实准确的 multiple-115
        "multiple-128",  # 一题两问且重复 multiple-83 & 84
        "multiple-129",  # 重复 multiple-93（D 项均已补全）
        "multiple-130",  # 重复 multiple-123
        "multiple-132",  # 重复 multiple-86
        "multiple-133",  # C 项“物质反映”错字且重复 multiple-81
        # 判断 #49–#73 中与 #1–#48 实质重复的 19 题（保留唯一新题 49,55,60,65,67,71）
        "judge-50", "judge-51", "judge-52", "judge-53", "judge-54",
        "judge-56", "judge-57", "judge-58", "judge-59", "judge-61",
        "judge-62", "judge-63", "judge-64", "judge-66", "judge-68",
        "judge-69", "judge-70", "judge-72", "judge-73",
        # 简答重复
        "short-53",  # 重复 short-49
        "short-79",  # 重复 short-35
        "short-88",  # 重复 short-29
    }

    # --- 2. Clear error fixes & misclassified moves ---
    # 单选 #109 -> 实为多选 ABD，移入多选题区
    q = by_id["single-109"]
    q["section"] = "multiple"
    q["answers"] = ["A", "B", "D"]
    q["multiSelect"] = True
    q["multiInSingle"] = False
    set_opt(q, "A", "生产力是最活跃、最革命的因素，生产关系则是相对稳定的因素")
    q["explanation"] = (
        "【已校订：原题误归入单选题并仅标A】2023年版教材（p.135）指出：生产力是生产的物质内容、"
        "本源的第一性因素和最活跃最革命的因素，生产关系是生产的社会形式与相对稳定的派生因素，故ABD正确，C错误。"
    )
    q["corrected"] = True

    # 单选 #180 -> 移入多选题区
    q = by_id["single-180"]
    q["section"] = "multiple"
    q["answers"] = ["B", "C"]
    q["multiSelect"] = True
    q["multiInSingle"] = False
    q["explanation"] = "【已校订：原题置于单选题区，现移入多选题】实践与认识、真理与价值的统一都是具体的、历史的统一。"
    q["corrected"] = True

    # 单选 #79 -> 题干与答案错位修正
    q = by_id["single-79"]
    q["stem"] = "实践主体与客体相互作用的双向运动表现为（  ）。"
    q["explanation"] = (
        "【已校订：原题干误作“实践的历史发展过程中，实践的特点发生了什么样的变化”】"
        "主体客体化和客体主体化是实践主体与客体相互作用的双向运动；实践的基本特征为客观实在性、自觉能动性、社会历史性。"
    )
    q["corrected"] = True

    # 多选 #115（替代已删除的错误题 #114）
    q = by_id["multiple-115"]
    set_opt(q, "D", "共产主义者同盟")
    q["explanation"] = (
        "2023年版教材（p.7, p.282–283）：马克思主义诞生（1848年）后领导国际工人运动的组织依次为第一国际（国际工人协会，1864）、"
        "第二国际（1889）、第三国际（共产国际，1919）。巴黎公社是无产阶级政权尝试，共产主义者同盟建于1847年（早于马克思主义诞生）。"
    )
    q["corrected"] = True

    # 多选 #24 -> 拔苗助长争议，兼容 ABCE 与 ABCDE 并提示
    q = by_id["multiple-24"]
    q["acceptedSets"] = [["A", "B", "C", "E"], ["A", "B", "C", "D", "E"]]
    q["explanation"] = (
        "【口径提示】A、B、C、E 均正面体现量变质变及“度”的原理；D项“拔苗助长”在主流考题中常归为违背客观规律、夸大主观能动性（选ABCE），"
        "部分旧五选题库按“反面说明违背量变积累”全选ABCDE。本题刷题系统同时认可 ABCE 与 ABCDE。"
    )

    # 判断 #22 -> 修正解析中“一般改革”与“社会主义改革”混同
    q = by_id["judge-22"]
    q["explanation"] = (
        "【已校订解析】2023年版教材（p.162）：一般意义上的社会改革存在于多种社会形态中，是在不改变社会基本制度的前提下解决社会基本矛盾、"
        "促进生产力发展和社会进步的有效途径和手段；只有社会主义改革才是“社会主义制度的自我完善和发展”（p.162, p.301）。"
    )
    q["corrected"] = True

    # 简答 #12 -> 补全价值评价第4个特点
    q = by_id["short-12"]
    q["answerText"] = (
        "①以主客体之间的价值关系为认识对象；"
        "②评价结果与评价主体直接相关；"
        "③评价结果正确与否，依赖对客体状况和主体需要的正确认识；"
        "④价值评价有科学与非科学之别（衡量标准在于是否符合社会历史发展客观规律和最广大人民的根本利益）。【已按2023年版教材p.105–106补全第④点】"
    )
    q["corrected"] = True

    # 简答 #74 -> 修正“社会必要劳动时间”与社会/个别劳动生产率混淆
    q = by_id["short-74"]
    q["answerText"] = (
        "在其他条件不变、同一劳动时间内，劳动生产率越高，生产的使用价值（商品）数量越多；"
        "单位商品的价值量与生产该商品的社会劳动生产率成反比。"
        "在同一劳动时间内，社会劳动生产率提高不改变商品的价值总量；若个别劳动生产率提高（社会劳动生产率不变），"
        "该生产者在同一劳动时间内创造的社会价值总量会增加。【已校订末句概念】"
    )
    q["corrected"] = True

    # 简答 #8 -> 补全国家垄断资本主义核心实质（2023版教材p.246原文）
    q = by_id["short-8"]
    q["answerText"] = (
        "实质是私人垄断资本利用国家机器来为其发展服务的手段，是私人垄断资本为了维护垄断统治和获取高额垄断利润，"
        "而与国家政权相结合的一种垄断资本主义形式（本质上是资产阶级国家力量同垄断组织力量结合在一起的垄断资本主义）。"
        "其产生和发展，归根到底是生产力发展、生产社会化程度提高以及资本主义基本矛盾发展的结果。【已按2023年版教材p.246补全实质】"
    )
    q["corrected"] = True

    # 简答 #32 -> 依据2023版教材p.280核定1824年
    q = by_id["short-32"]
    q["answerText"] = "新和谐公社。2023年版教材（p.280）明确记载：“1824年，他到美洲从事共产主义试验，在印第安纳州建立了‘新和谐公社’。”"
    q["needsReview"] = False
    q["corrected"] = True

    # 简答 #80 / #83 / #92 -> 结合 2025.12.14 真题共享核定与补充
    q = by_id["short-80"]
    q["answerText"] = "实践中介分为物质性工具系统和语言符号工具系统两个子系统。在单选真题（选项含工具、思维方法、语言等）中，其核心为生产工具（物质性工具）。"
    q["needsReview"] = False
    q["corrected"] = True

    q = by_id["short-83"]
    q["answerText"] = "共产主义的远大理想（已对照 2025.12.14 真题共享第106题核定，原题为单选题）。"
    q["needsReview"] = False
    q["corrected"] = True

    q = by_id["short-92"]
    q["answerText"] = "原题干略简（待核对）。按2023年版教材导论，推进马克思主义中国化时代化的必由之路是坚持“两个结合”（同中国具体实际相结合、同中华优秀传统文化相结合），在新时代坚持和发展中国特色社会主义。"

    # --- 3. Disputed / edition-difference helpful notes ---
    append_note(
        by_id["judge-13"],
        "【教材对照提示】2023年版教材中，“具体问题具体分析”是马克思主义的活的灵魂（p.57–58），“实事求是、群众路线、独立自主”是毛泽东思想的活的灵魂（p.11）。部分校内思政广义题库将本题判正确，遇严格哲学辨析或单选题请以教材为准。"
    )
    append_note(
        by_id["judge-21"],
        "【口径提示】2023年版教材（p.92）强调真理的“内容”不依赖人的意识，但真理本身属于认识形式，不能脱离意识存在，故严谨口径判错误；个别机考题库若作简称可能判正确，留意平时作业口径。"
    )
    append_note(
        by_id["judge-45"],
        "【术语提示】2023年版教材规范称“第一阶段”和“高级阶段”，部分题库通俗写作“初级阶段”。"
    )
    append_note(
        by_id["multiple-12"],
        "【版本提示】本题沿用毛泽东《实践论》及旧版题库口径（阶级性、实践性）；2023年版教材导论将马克思主义鲜明特征概括为科学性、人民性、实践性、发展性，本质属性为人民性。"
    )
    append_note(
        by_id["multiple-100"],
        "【教材对照】2023年版教材第六章规范表述为“从空想到科学、从理想到现实、从一国到多国”，故不选B。"
    )
    append_note(
        by_id["multiple-112"],
        "【范围提示】2023年版教材（p.279）第二阶段为“18世纪的空想平均共产主义”，正文列举摩莱里、马布利（考题常补巴贝夫）；魏特林是19世纪德国工人空想平均共产主义代表，本题未限定18世纪故全选ABCD。"
    )
    append_note(
        by_id["multiple-120"],
        "【版本提示】该表述出自旧版教材，高校题库仍普遍沿用。"
    )
    append_note(
        by_id["multiple-122"],
        "【教材对照】2023年版教材（p.11）规范的“三大规律”为：共产党执政规律、社会主义建设规律、人类社会发展规律（本题A项简写作“社会主义基本规律”）。"
    )
    append_note(
        by_id["multiple-123"],
        "【教材对照】2023年版教材规范“三大规律”为：共产党执政规律、社会主义建设规律、人类社会发展规律（本题在给定选项下排除B选ACD）。"
    )
    append_note(
        by_id["multiple-83"],
        "货币有价值尺度、流通手段、贮藏手段、支付手段、世界货币五种职能，其中最基本的职能是价值尺度和流通手段（AB）。"
    )
    append_note(
        by_id["multiple-84"],
        "货币具有价值尺度、流通手段、贮藏手段、支付手段、世界货币五种职能，最基本的是价值尺度和流通手段。"
    )
    append_note(
        by_id["single-18"],
        "【提示】B项“德国古典哲学”是教材完整标准答案；D项仅为其中一部分，单选以最完整的B项为准。"
    )
    by_id["single-84"]["stem"] = "人类社会（生活）的本质是（  ）。"
    append_note(
        by_id["single-84"],
        "【教材对照】马克思原话及教材规范表述为“全部社会生活在本质上是实践的”，注意与第一章“人类社会的物质性”区分。"
    )
    append_note(
        by_id["single-181"],
        "教材规范表述为“全部社会生活在本质上是实践的”。"
    )
    by_id["single-183"]["explanation"] = (
        "选B。2023年版教材（p.95）规范表述为：真理永远处在由真理的相对性走向绝对性、接近绝对性的转化和发展过程中。（原题仅列A、B、C三项）"
    )
    by_id["short-3"]["answerText"] = (
        "真理永远处在由真理的相对性走向绝对性、接近绝对性的转化和发展过程中（传统简述：通过无数相对真理不断接近绝对真理的过程）。"
    )
    by_id["short-78"]["answerText"] = (
        "实践主体是具有一定主体能力、从事现实社会实践活动的人，2023年版教材（p.75）划分为个体主体、群体主体和人类主体三种基本形态（旧教辅常将后两者合称社会主体）。"
        "通常的马原教材将人工智能视为人的实践工具，不能直接等同于独立实践主体。"
    )
    by_id["short-64"]["answerText"] = "无产阶级专政和社会主义民主。（注：该句出自旧版教材，高校题库普遍沿用）"

    # --- 4. Fix all typos, missing words, truncated options, and punctuation ---
    # 单选
    set_opt(by_id["single-4"], "C", "它是植根于实践基础之上不断发展着的理论")
    by_id["single-6"]["stem"] = by_id["single-6"]["stem"].replace("传播最广的的", "传播最广的")
    by_id["single-20"]["stem"] = "1844年下半年，马克思和恩格斯合作完成的第一部著作是（  ）。"
    by_id["single-21"]["stem"] = '（  ）是我们党创新理论的"根"。'
    by_id["single-51"]["stem"] = by_id["single-51"]["stem"].replace("反应", "反映")
    by_id["single-61"]["stem"] = by_id["single-61"]["stem"].replace("主观映像", "主观映象")
    set_opt(by_id["single-62"], "C", "人的意识是能动的，动物的意识是被动的")
    set_opt(by_id["single-66"], "A", "实践—认识—实践")
    set_opt(by_id["single-66"], "B", "认识—实践—认识")
    set_opt(by_id["single-66"], "C", "感性认识—理性认识—感性认识")
    set_opt(by_id["single-66"], "D", "概念—判断—推理")
    set_opt(by_id["single-108"], "A", "社会存在和社会意识之间的矛盾")
    by_id["single-138"]["stem"] = by_id["single-138"]["stem"].replace('看不见的手"是', '看不见的手"的是')
    set_opt(by_id["single-139"], "D", "商品不可能既有使用价值又有价值")
    by_id["single-146"]["stem"] = "资本的价值构成是指（  ）。"
    by_id["single-148"]["stem"] = "资本主义无法根除的基本矛盾是（  ）。"
    by_id["single-158"]["stem"] = "当代资本主义条件下，大公司经营活动的实际控制者是（  ）。"
    by_id["single-166"]["stem"] = by_id["single-166"]["stem"].replace("两个绝不会", "两个决不会")

    # 多选
    by_id["multiple-2"]["stem"] = "马克思主义作为科学的世界观和方法论，其理论基础是（  ）。"
    set_opt(by_id["multiple-5"], "A", "各国基本国情")
    set_opt(by_id["multiple-5"], "B", "时代特征")
    set_opt(by_id["multiple-5"], "C", "中国具体实际")
    set_opt(by_id["multiple-5"], "D", "中华优秀传统文化")
    by_id["multiple-21"]["stem"] = "造成意识主观性差异的原因是（  ）。"
    by_id["multiple-34"]["stem"] = "矛盾的同一性在事物发展中的作用表现为（  ）。"
    by_id["multiple-36"]["stem"] = by_id["multiple-36"]["stem"].replace("增加了眼镜一只", "增加了眼睛一只")
    set_opt(by_id["multiple-86"], "A", "与普通商品的使用价值不同")
    append_note(by_id["multiple-86"], "劳动力的使用价值是劳动，能够创造新价值；资本积累的直接源泉是剩余价值，故C错误。")
    set_opt(by_id["multiple-93"], "D", "资本主义意识形态促进和完善了资本主义生产方式")
    append_note(by_id["multiple-93"], "2023年版教材（p.271）：资本主义政治制度和意识形态在保护、促进和完善资本主义生产方式方面曾起过重要作用（原题D项漏末尾“生产方式”四字，已补全）。")
    set_opt(by_id["multiple-103"], "A", "16—17世纪早期空想社会主义")
    by_id["multiple-109"]["stem"] = by_id["multiple-109"]["stem"].replace("空想平均社会主义", "空想平均共产主义")
    by_id["multiple-112"]["stem"] = by_id["multiple-112"]["stem"].replace("空想平均社会主义", "空想平均共产主义")
    by_id["multiple-111"]["stem"] = by_id["multiple-111"]["stem"].replace("历史周期律", "历史周期率")
    set_opt(by_id["multiple-113"], "A", "苏联模式促进了社会主义制度的巩固和发展")
    append_note(by_id["multiple-121"], "注：《共产党宣言》为马克思恩格斯合著，《〈政治经济学批判〉序言》为马克思单独所著。")

    # 判断
    by_id["judge-3"]["stem"] = "辩证唯物主义和历史唯物主义是马克思主义的哲学基础。"
    by_id["judge-4"]["stem"] = by_id["judge-4"]["stem"].replace("主观映像", "主观映象")
    by_id["judge-4"]["explanation"] = by_id["judge-4"]["explanation"].replace("主观映像", "主观映象")
    by_id["judge-10"]["extra"] = by_id["judge-10"]["extra"].replace("主观映像", "主观映象")
    by_id["judge-15"]["stem"] = by_id["judge-15"]["stem"].replace("马克思辩证唯物主义", "马克思主义辩证唯物主义")
    by_id["judge-31"]["stem"] = "劳动力价值是由生产、发展、维持和延续劳动力所必需的生活必需品的价值决定的。"
    by_id["judge-43"]["stem"] = by_id["judge-43"]["stem"].replace("工人阶级合无产阶级", "工人阶级和无产阶级")
    append_note(by_id["judge-42"], "注：原题“资本主义的肉体”疑为“资本家的肉体”误录，无论如何均判错误。")

    # 简答
    by_id["short-23"]["answerText"] = "辩证唯物主义和历史唯物主义。"
    by_id["short-28"]["answerText"] = by_id["short-28"]["answerText"].replace("---", "—")
    by_id["short-46"]["stem"] = by_id["short-46"]["stem"].replace("主观映像", "主观映象")
    by_id["short-67"]["answerText"] = by_id["short-67"]["answerText"].replace("---", "—")
    by_id["short-103"]["answerText"] = by_id["short-103"]["answerText"].replace("------", "——")

    # Tag existing 2026 real-exam & review-PDF matches, and append reconstructed additions
    for q in all_questions:
        if q["id"] in EXISTING_2026_IDS:
            q["is2026"] = True
        if q["id"] in EXISTING_REVIEW_PDF_IDS:
            q["inReviewPdf"] = True

    kept = [q for q in all_questions if q["id"] not in drop_ids]
    kept.extend([dict(item) for item in NEW_2026_QUESTIONS])
    kept.extend([dict(item) for item in NEW_REVIEW_PDF_QUESTIONS])
    kept.extend([dict(item) for item in NEW_XYH_QUESTIONS])

    # ===== Deep Consolidation: Prefer real original exam questions over recall/reconstructed duplicates =====
    # Transfer tags (is2026, inReviewPdf) to surviving original questions before dropping redundant items
    consolidate_transfers = {
        # Reconstructed recall -> real original
        "r2025-s2": ("single-147", ["is2026"]),
        "r2025-s3": ("single-139", ["is2026"]),
        "r2026-m4": ("multiple-94", ["is2026"]),
        "r2026-m7": ("multiple-58", ["is2026"]),
        "r2026-s4": ("xyh-1-9", ["is2026"]),
        # Within-section objective duplicates -> cleaner original
        "single-18": ("single-17", ["is2026", "inReviewPdf"]),
        "single-58": ("single-54", ["is2026", "inReviewPdf"]),
        "single-79": ("single-87", ["is2026", "inReviewPdf"]),
        "single-84": ("single-80", ["is2026", "inReviewPdf"]),
        "single-181": ("single-80", ["is2026"]),
        "single-116": ("single-184", ["is2026", "inReviewPdf"]),
        "single-183": ("single-85", ["is2026", "inReviewPdf"]),
        "multiple-8": ("multiple-1", ["is2026", "inReviewPdf"]),
        "single-180": ("multiple-53", ["is2026", "inReviewPdf"]),
        "multiple-116": ("multiple-113", ["is2026", "inReviewPdf"]),
        "multiple-123": ("multiple-122", ["is2026", "inReviewPdf"]),
        # Recall-only short-answers that already have an exact original objective twin
        "short-2": ("single-7", ["is2026"]),
        "short-3": ("single-85", ["is2026"]),
        "short-4": ("single-111", ["is2026"]),
        "short-5": ("single-112", ["is2026"]),
        "short-6": ("single-88", ["is2026"]),
        "short-9": ("single-171", ["is2026"]),
        "short-10": ("multiple-34", ["is2026"]),
        "short-11": ("single-54", ["is2026"]),
        "short-13": ("multiple-69", ["is2026"]),
        "short-14": ("r2026-m12", ["is2026"]),
        "short-15": ("multiple-3", ["is2026"]),
        "short-16": ("single-110", ["is2026"]),
        "short-17": ("single-59", ["is2026"]),
        "short-18": ("multiple-40", ["is2026"]),
        "short-19": ("single-172", ["is2026"]),
        "short-20": ("single-47", ["is2026"]),
        "short-21": ("single-51", ["is2026"]),
        "short-22": ("multiple-101", ["is2026"]),
        "short-23": ("judge-3", ["is2026"]),
        "short-24": ("multiple-90", ["is2026"]),
        "short-25": ("xyh-2-23", ["is2026"]),
        "short-26": ("single-11", ["is2026"]),
        "short-27": ("single-113", ["is2026"]),
        "short-28": ("single-160", ["is2026"]),
        "short-29": ("single-22", ["is2026"]),
        "short-30": ("multiple-50", ["is2026"]),
        "short-32": ("single-173", ["is2026"]),
        "short-33": ("single-9", ["is2026"]),
        "short-34": ("multiple-117", ["is2026"]),
        "short-35": ("multiple-109", ["is2026"]),
        "short-36": ("single-142", ["is2026"]),
        "short-37": ("single-60", ["is2026"]),
        "short-38": ("judge-32", ["is2026"]),
        "short-39": ("judge-45", ["is2026"]),
        "short-40": ("single-143", ["is2026"]),
        "short-41": ("single-158", ["is2026"]),
        "short-42": ("multiple-70", ["is2026"]),
        "short-44": ("multiple-113", ["is2026"]),
        "short-45": ("single-56", ["is2026"]),
        "short-46": ("single-61", ["is2026"]),
        "short-47": ("multiple-92", ["is2026"]),
        "short-48": ("single-86", ["is2026"]),
        "short-49": ("multiple-71", ["is2026"]),
        "short-50": ("single-144", ["is2026"]),
        "short-51": ("multiple-39", ["is2026"]),
        "short-52": ("multiple-56", ["is2026"]),
        "short-54": ("single-145", ["is2026"]),
        "short-56": ("multiple-95", ["is2026"]),
        "short-57": ("xyh-2-52", ["is2026"]),
        "short-58": ("multiple-119", ["is2026"]),
        "short-59": ("single-146", ["is2026"]),
        "short-60": ("single-107", ["is2026"]),
        "short-61": ("multiple-94", ["is2026"]),
        "short-62": ("single-20", ["is2026"]),
        "short-63": ("single-166", ["is2026"]),
        "short-64": ("multiple-120", ["is2026"]),
        "short-66": ("multiple-72", ["is2026"]),
        "short-67": ("multiple-85", ["is2026"]),
        "short-68": ("single-155", ["is2026"]),
        "short-69": ("single-19", ["is2026"]),
        "short-70": ("judge-34", ["is2026"]),
        "short-71": ("multiple-96", ["is2026"]),
        "short-72": ("multiple-49", ["is2026"]),
        "short-73": ("single-21", ["is2026"]),
        "short-74": ("single-128", ["is2026"]),
        "short-75": ("multiple-97", ["is2026"]),
        "short-76": ("single-126", ["is2026"]),
        "short-77": ("single-136", ["is2026"]),
        "short-80": ("multiple-58", ["is2026"]),
        "short-81": ("single-148", ["is2026"]),
        "short-82": ("single-48", ["is2026"]),
        "short-83": ("r2025-s1", ["is2026"]),
        "short-84": ("judge-8", ["is2026"]),
        "short-85": ("multiple-64", ["is2026"]),
        "short-86": ("r2026-q2", ["is2026"]),
        "short-87": ("multiple-98", ["is2026"]),
        "short-89": ("single-33", ["is2026"]),
        "short-90": ("single-87", ["is2026"]),
        "short-91": ("single-184", ["is2026"]),
        "short-93": ("single-120", ["is2026"]),
        "short-94": ("multiple-57", ["is2026"]),
        "short-95": ("single-42", ["is2026"]),
        "short-97": ("single-63", ["is2026"]),
        "short-98": ("multiple-32", ["is2026"]),
        "short-99": ("multiple-111", ["is2026"]),
        "short-100": ("single-179", ["is2026"]),
        "short-101": ("single-115", ["is2026"]),
        "short-102": ("single-147", ["is2026"]),
        "short-103": ("multiple-54", ["is2026"]),
        "short-104": ("single-139", ["is2026"]),
        "short-105": ("single-159", ["is2026"]),
        "short-106": ("multiple-87", ["is2026"]),
        "short-107": ("single-175", ["is2026"]),
    }

    # ===== 2025.12.14 共享真题专题精确 ID 映射 =====
    is2025_ids = {
        # 单选 & 多选 & 判断原题（对应 20251214 马原真题共享 #0 - #144）
        "single-4", "single-7", "single-9", "single-11", "single-14", "single-19",
        "single-20", "single-21", "single-22", "single-33", "single-42", "single-47",
        "single-48", "single-51", "single-54", "single-56", "single-59", "single-60",
        "single-61", "single-63", "single-80", "single-85", "single-86", "single-87",
        "single-88", "single-107", "single-110", "single-111", "single-112", "single-113",
        "single-115", "single-120", "single-126", "single-128", "single-136", "single-139",
        "single-142", "single-143", "single-144", "single-145", "single-146", "single-147",
        "single-148", "single-155", "single-158", "single-159", "single-160", "single-166",
        "single-171", "single-172", "single-173", "single-174", "single-175", "single-176",
        "single-179", "single-184", "r2025-s1", "xyh-2-23", "xyh-2-38", "xyh-2-52",
        "multiple-3", "multiple-13", "multiple-32", "multiple-34", "multiple-36",
        "multiple-39", "multiple-40", "multiple-49", "multiple-50", "multiple-53",
        "multiple-54", "multiple-56", "multiple-57", "multiple-58", "multiple-60",
        "multiple-64", "multiple-69", "multiple-70", "multiple-71", "multiple-72",
        "multiple-81", "multiple-83", "multiple-84", "multiple-85", "multiple-86",
        "multiple-87", "multiple-90", "multiple-92", "multiple-93", "multiple-94",
        "multiple-95", "multiple-96", "multiple-97", "multiple-98", "multiple-101",
        "multiple-109", "multiple-111", "multiple-113", "multiple-117", "multiple-118",
        "multiple-119", "multiple-120", "multiple-122", "multiple-131", "r2026-m12",
        "judge-3", "judge-4", "judge-7", "judge-8", "judge-9", "judge-10", "judge-11",
        "judge-17", "judge-18", "judge-19", "judge-20", "judge-21", "judge-24",
        "judge-25", "judge-27", "judge-32", "judge-33", "judge-34", "judge-35",
        "judge-36", "judge-37", "judge-39", "judge-40", "judge-41", "judge-45",
        "judge-46", "judge-47", "judge-48", "judge-49", "judge-55", "judge-60",
        "judge-65", "judge-67", "judge-71",
        # 20251214 共享题库中保留的独立简答专题卡
        "short-1", "short-7", "short-8", "short-12", "short-31", "short-43",
        "short-55", "short-65", "short-78", "short-92", "short-96", "r2026-q2",
    }

    kept_map = {q["id"]: q for q in kept}
    for src_id, (dst_id, tags) in consolidate_transfers.items():
        src_q = kept_map.get(src_id)
        dst_q = kept_map.get(dst_id)
        if src_q and dst_q:
            for t in tags:
                if src_q.get(t):
                    dst_q[t] = True

    kept = [q for q in kept if q["id"] not in consolidate_transfers]
    for q in kept:
        if q["id"] in is2025_ids:
            q["is2025"] = True
        if q["id"] == "r2025-s1":
            q["is2026"] = False  # 属于 2025.12.14 共享真题，不混入 2026 清单

    order = {"single": 0, "multiple": 1, "judge": 2, "short": 3}
    kept.sort(
        key=lambda x: (
            order[x["section"]],
            1 if x.get("reconstructed") else (2 if x.get("fromReviewPdf") else (3 if x.get("fromXyhPdf") else 0)),
            x["number"],
        )
    )

    # Renumber sequentially within each section while preserving stable IDs
    counters = {"single": 0, "multiple": 0, "judge": 0, "short": 0}
    for q in kept:
        counters[q["section"]] += 1
        q["number"] = counters[q["section"]]

    # Apply 2023-textbook chapter/source/explanation enrichment if present
    if ENRICHMENT_JSON.exists():
        enrich = json.loads(ENRICHMENT_JSON.read_text(encoding="utf-8"))
        for q in kept:
            info = enrich.get(q["id"])
            if info:
                q["chapter"] = info["chapter"]
                q["source"] = info["source"]
                q["explanation"] = info["explanation"]

    return kept, counters


def export_clean_markdown(questions, counters):
    lines = [
        "# 马克思主义基本原理统一题库（2023版教材校订去重版）",
        "",
        f"共 **{len(questions)}** 题（单选 {counters['single']} + 多选 {counters['multiple']} + 判断 {counters['judge']} + 简答 {counters['short']}）。"
        "已对照《马克思主义基本原理（2023年版）》完成错答修正、错归题型调整、错别字与残缺选项补全、教材口径注释及重复题清理。",
        "",
    ]

    sec_titles = [
        ("single", f"## 单选题（{counters['single']}题）"),
        ("multiple", f"## 多选题（{counters['multiple']}题）"),
        ("judge", f"## 判断题（{counters['judge']}题）"),
        ("short", f"## 简答与知识问答题（{counters['short']}题）"),
    ]

    for sec_key, heading in sec_titles:
        lines.append(heading)
        lines.append("")
        for q in (x for x in questions if x["section"] == sec_key):
            if sec_key in ("single", "multiple"):
                ans_str = "".join(q["answers"])
                stem_with_ans = q["stem"].replace("（  ）", f"（{ans_str}）", 1)
                if f"（{ans_str}）" not in stem_with_ans:
                    stem_with_ans = f"{q['stem']}（{ans_str}）"
                lines.append(f"{q['number']}. {stem_with_ans}")
                for o in q["options"]:
                    lines.append(f"   {o['key']}. {o['text']}")
                if q.get("source"):
                    lines.append(f"   课本来源：{q['source']}")
                if q.get("explanation"):
                    lines.append(f"   解析：{q['explanation'].replace(chr(10), ' ')}")
                lines.append("")
            elif sec_key == "judge":
                ans_str = "正确" if q["answer"] else "错误"
                lines.append(f"{q['number']}. {q['stem']}（{ans_str}）")
                if q.get("source"):
                    lines.append(f"   课本来源：{q['source']}")
                if q.get("explanation"):
                    lines.append(f"   解析：{q['explanation'].replace(chr(10), ' ')}")
                if q.get("extra"):
                    lines.append(f"   补充来源：{q['extra']}")
                lines.append("")
            elif sec_key == "short":
                lines.append(f"{q['number']}. {q['stem']}")
                lines.append(f"   答案：{q['answerText']}")
                if q.get("source"):
                    lines.append(f"   课本来源：{q['source']}")
                if q.get("explanation"):
                    lines.append(f"   考点点拨：{q['explanation'].replace(chr(10), ' ')}")
                lines.append("")

    OUTPUT_CLEAN_MD.write_text("\n".join(lines), encoding="utf-8")


def main():
    md_text = SOURCE_MD.read_text(encoding="utf-8")
    sections = split_sections(md_text)

    raw_questions = []
    for sec_name, sec_text in sections.items():
        if sec_name.startswith("单选题"):
            for num, raw in split_items(sec_text):
                raw_questions.append(parse_choice_item(num, raw, "single"))
        elif sec_name.startswith("多选题"):
            for num, raw in split_items(sec_text):
                raw_questions.append(parse_choice_item(num, raw, "multiple"))
        elif sec_name.startswith("判断题"):
            for num, raw in split_items(sec_text):
                raw_questions.append(parse_judge_item(num, raw))
        elif sec_name.startswith("简答与知识问答题"):
            for num, raw in split_items(sec_text):
                raw_questions.append(parse_short_item(num, raw))

    curated, counters = curate_questions(raw_questions)

    # Validation checks
    for q in curated:
        if q["section"] in ("single", "multiple"):
            assert q["answers"], f"Missing answers: {q['id']}"
            assert len(q["options"]) >= 3, f"Too few options: {q['id']}"
            if q["section"] == "single":
                assert len(q["answers"]) == 1, f"Multi answer in single: {q['id']}"
        elif q["section"] == "judge":
            assert q["answer"] in (True, False), f"Missing judge answer: {q['id']}"
        elif q["section"] == "short":
            assert q["answerText"], f"Missing short answer: {q['id']}"

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_JSON.write_text(json.dumps(curated, ensure_ascii=False, indent=2), encoding="utf-8")
    OUTPUT_JS.write_text(
        "window.QUESTION_BANK = " + json.dumps(curated, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )
    export_clean_markdown(curated, counters)

    print(f"Raw parsed: {len(raw_questions)}")
    print(f"Curated total: {len(curated)} -> {counters}")
    print(f"2026 real-exam tagged: {sum(1 for q in curated if q.get('is2026'))} (reconstructed: {sum(1 for q in curated if q.get('reconstructed'))})")
    print(f"2025 shared-exam tagged: {sum(1 for q in curated if q.get('is2025'))} (both 2025&2026: {sum(1 for q in curated if q.get('is2025') and q.get('is2026'))})")
    print(f"Review-PDF tagged: {sum(1 for q in curated if q.get('inReviewPdf'))} (added: {sum(1 for q in curated if q.get('fromReviewPdf'))})")
    print(f"Textbook source & explanation coverage: {sum(1 for q in curated if q.get('source') and q.get('explanation'))}/{len(curated)}")
    print(f"Needs review remaining: {sum(1 for q in curated if q.get('needsReview'))}")
    print(f"Corrected tagged: {sum(1 for q in curated if q.get('corrected'))}")
    print("Wrote:", OUTPUT_JS, OUTPUT_JSON, OUTPUT_CLEAN_MD)


if __name__ == "__main__":
    main()
