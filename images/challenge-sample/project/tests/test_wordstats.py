from wordstats import top_words, word_count


def test_word_count_simple():
    assert word_count("the quick brown fox") == 4


def test_word_count_empty():
    assert word_count("") == 0


def test_word_count_extra_whitespace():
    assert word_count("  hello \n  world\t") == 2


def test_top_words_counts_case_insensitively():
    assert top_words("The cat and the hat", 1) == [("the", 2)]


def test_top_words_breaks_ties_alphabetically():
    assert top_words("b a c a b", 2) == [("a", 2), ("b", 2)]
