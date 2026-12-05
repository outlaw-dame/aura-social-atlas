defmodule Bonfire.RelayClient.DisposablePostgresTest do
  use ExUnit.Case, async: true
  alias Bonfire.RelayClient.Test.DisposablePostgres

  test "only explicitly named disposable loopback databases are accepted" do
    assert DisposablePostgres.allowed?("ecto://postgres@127.0.0.1:5544/relay_client_test")
    assert DisposablePostgres.allowed?("postgresql://postgres@127.0.0.1:5432/relay_client_test")

    for url <- [
          nil,
          "",
          "ecto://postgres@127.0.0.1:5432/production",
          "ecto://postgres@db.example.org:5432/relay_client_test",
          "ecto://postgres@localhost:5432/relay_client_test",
          "ecto://postgres@127.0.0.1:5432/relay_client_test?host=db.example.org",
          "ecto://postgres@127.0.0.1:5432/relay_client_test#fragment",
          "ecto://postgres@127.0.0.1/relay_client_test"
        ] do
      refute DisposablePostgres.allowed?(url)
      assert_raise RuntimeError, ~r/disposable loopback/, fn -> DisposablePostgres.require!(url) end
    end
  end
end
