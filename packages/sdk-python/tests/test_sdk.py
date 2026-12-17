import json
import unittest

from hitchquill_sdk import HitchQuillAgent


class HitchQuillSdkTest(unittest.TestCase):
    def test_creates_idempotent_run(self) -> None:
        requests = []

        def transport(url, method, headers, body):
            requests.append((url, method, headers, json.loads(body)))
            return 202, json.dumps(
                {
                    "run": {
                        "id": "run-1",
                        "status": "queued",
                        "objective": "inspect",
                        "cursor": 1,
                    }
                }
            ).encode()

        agent = HitchQuillAgent(
            "https://hitchquill.example/", token="secret", transport=transport
        )
        run = agent.run(
            repository="repository",
            objective="inspect",
            owner="owner",
            idempotency_key="request-1",
        )
        self.assertEqual("run-1", run.id)
        self.assertEqual("request-1", requests[0][3]["idempotencyKey"])
        self.assertEqual("Bearer secret", requests[0][2]["authorization"])


if __name__ == "__main__":
    unittest.main()
