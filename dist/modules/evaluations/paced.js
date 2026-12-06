export function planPaced(input) {
    const { questionIds, startedAt, questionMs, globalDeadline, now, sectionOf, sessionMs } = input;
    let sessionKey;
    let sessionEnd = null;
    const byQuestion = new Map(input.rows.map((row) => [row.questionId, row]));
    const timeouts = [];
    let openedAt = startedAt;
    for (let index = 0; index < questionIds.length; index += 1) {
        const questionId = questionIds[index];
        const row = byQuestion.get(questionId);
        const start = row?.openedAt ?? openedAt;
        if (sectionOf && sessionMs && sectionOf[index] !== sessionKey) {
            sessionKey = sectionOf[index];
            sessionEnd = start.getTime() + sessionMs;
        }
        if (row?.closedAt) {
            openedAt = row.closedAt;
            continue;
        }
        const limits = [questionMs === null ? null : start.getTime() + questionMs, globalDeadline?.getTime() ?? null, sessionMs ? sessionEnd : null].filter((value) => value !== null);
        const end = limits.length ? Math.min(...limits) : null;
        // Strictly after the limit: a request arriving exactly at it is still on time.
        if (end !== null && now.getTime() > end) {
            timeouts.push({ questionId, openedAt: start, closedAt: new Date(end) });
            openedAt = new Date(end);
            if (globalDeadline && end >= globalDeadline.getTime())
                return { timeouts, current: null, unreached: questionIds.slice(index + 1), finished: "GLOBAL_DEADLINE" };
            continue;
        }
        return { timeouts, current: { questionId, openedAt: start, expiresAt: end === null ? null : new Date(end) }, unreached: [], finished: "NONE" };
    }
    return { timeouts, current: null, unreached: [], finished: "ALL_CLOSED" };
}
