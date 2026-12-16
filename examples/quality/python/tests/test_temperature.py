import unittest

from alarms import overheated
from decoder import decode


class TemperatureTests(unittest.TestCase):
    def test_negative(self):
        self.assertEqual(decode('{"celsius": -2.5}'), -2.5)

    def test_invalid_reading(self):
        for value in ("true", "null", '"hot"'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                decode('{"celsius": ' + value + '}')

    def test_threshold(self):
        self.assertFalse(overheated('{"celsius": 29.9}'))
        self.assertTrue(overheated('{"celsius": 30}'))
