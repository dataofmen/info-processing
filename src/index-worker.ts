/** 색인을 따로 띄운 프로세스에서 만든다(indexer.ts의 buildIndexIsolated가 실행). 결과는 stdout에 JSON 한 줄, 로그는 stderr */
import { buildIndex } from './indexer.ts';

try {
  process.stdout.write(JSON.stringify(await buildIndex()));
} catch (e: any) {
  console.error(String(e?.message || e));
  process.exitCode = 1;
}
