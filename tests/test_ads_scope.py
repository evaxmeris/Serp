import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services' / 'amazon-ads-engine'))
from api_fetcher import ApiFetcher


class ScopeTest(unittest.TestCase):
    @patch('urllib.request.urlopen', side_effect=AssertionError('offline'))
    @patch('modules.auth.AmazonAdsAuth.get_access_token', return_value='fixture')
    def test_profiles(self, token, network):
        for pid in ['123', '456', ' ', None, 'abc']:
            f = ApiFetcher(dict(client_id='fixture', client_secret='fixture',
                                refresh_token='fixture', profile_id=pid, marketplace='US'))
            if pid in ('123', '456'):
                self.assertEqual(f._client.auth.headers()['Amazon-Advertising-API-Scope'], pid)
            else:
                self.assertFalse(f.configured)
        network.assert_not_called()


if __name__ == '__main__':
    unittest.main()
