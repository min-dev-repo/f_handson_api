• 비동기 작업(fn) 실패 시 설정된 정책에 따라 재시도하는 retry(fn, options) 함수를 개선하세요.
• 재시도 조건: 네트워크 에러, HTTP 429, 5xx만 재시도합니다. 4xx(429 제외)는 즉시 실패(Fail-fast)해야 합니다.
• 백오프: 지수 백오프(baseDelayMs \* 2^attempt)에 maxDelayMs 상한과 Full Jitter(0 ~ delay 사이 무작위)를 적용하세요.
• Retry-After 우선: 에러 객체에 retryAfterMs가 있으면 백오프 계산보다 우선 적용하되 maxDelayMs를 넘지 않게 제한합니다.
• 취소 지원: AbortSignal이 전달되고 대기 중 취소되면 즉시 중단하고 AbortError를 던져야 합니다. (타이머 누수 금지)
• 테스트: 실제 대기 없이 Fake Timer와 주입 가능한 random 함수로 결정적(Deterministic) 테스트를 작성하세요.
