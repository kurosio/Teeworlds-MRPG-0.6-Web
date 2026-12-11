#!/usr/bin/env bash
# Small, dependency-free reader for sync.conf lines.
# Sourced by file-sync, install.sh and setup-server.sh; never executed.
#
# The file is parsed as data, never sourced: a malformed line can not run a
# command. Both forms are accepted: "KEY = value", "KEY=value", "PATH maps",
# "PATH = maps". Quotes keep a value with spaces together.

strip_ws() {
    local value=$1
    value=${value%$'\r'}
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    printf '%s' "$value"
}

# Remove the optional "=" between a directive and its arguments.
directive_rest() {
    local rest
    rest=$(strip_ws "$1")
    if [[ $rest == =* ]]; then
        rest=$(strip_ws "${rest#=}")
    fi
    printf '%s' "$rest"
}

# Drop one pair of surrounding quotes.
unquote() {
    local value=$1
    if [[ ${#value} -ge 2 && ${value:0:1} == '"' && ${value: -1} == '"' ]]; then
        value=${value:1:${#value}-2}
    elif [[ ${#value} -ge 2 && ${value:0:1} == "'" && ${value: -1} == "'" ]]; then
        value=${value:1:${#value}-2}
    fi
    printf '%s' "$value"
}

# Split arguments into NUL-separated words; quotes group a word with spaces.
split_words() {
    local rest=$1 word
    local -a words=()
    while [[ -n ${rest//[[:space:]]/} ]]; do
        rest="${rest#"${rest%%[![:space:]]*}"}"
        case $rest in
            \"*)
                rest=${rest#\"}
                word=${rest%%\"*}
                rest=${rest#*\"}
                ;;
            \'*)
                rest=${rest#\'}
                word=${rest%%\'*}
                rest=${rest#*\'}
                ;;
            *)
                word=${rest%%[[:space:]]*}
                rest=${rest#"$word"}
                ;;
        esac
        words+=("$word")
    done
    (( ${#words[@]} )) && printf '%s\0' "${words[@]}"
    return 0
}

read_words_into() {
    # shellcheck disable=SC2034 # the caller reads the resulting array
    local -n out=$1
    out=()
    # shellcheck disable=SC2034 # the caller reads the resulting array
    mapfile -d '' -t out < <(split_words "$2")
    return 0
}

# Name of the directive on this line: "PATH = x" → PATH, "PATH=x" → PATH.
line_directive() {
    local line=$1
    printf '%s' "${line%%[[:space:]=]*}"
}

# conf_value <file> <KEY> → the last value of a "KEY = value" line.
conf_value() {
    local file=$1 want=$2 line directive result=""
    [[ -f $file ]] || { printf '%s' ""; return 0; }
    while IFS= read -r line || [[ -n $line ]]; do
        line=$(strip_ws "$line")
        [[ -z $line || $line == \#* ]] && continue
        directive=$(line_directive "$line")
        [[ $directive == "$want" ]] || continue
        result=$(unquote "$(directive_rest "${line#"$directive"}")")
    done <"$file"
    printf '%s' "$result"
}

# conf_entries <file> <DIRECTIVE> → one line per entry, fields split by TAB.
conf_entries() {
    local file=$1 want=$2 line directive rest
    local -a words=()
    [[ -f $file ]] || return 0
    while IFS= read -r line || [[ -n $line ]]; do
        line=$(strip_ws "$line")
        [[ -z $line || $line == \#* ]] && continue
        directive=$(line_directive "$line")
        [[ $directive == "$want" ]] || continue
        rest=$(directive_rest "${line#"$directive"}")
        read_words_into words "$rest"
        (( ${#words[@]} )) || continue
        local IFS=$'\t'
        printf '%s\n' "${words[*]}"
    done <"$file"
}
